#!/usr/bin/env python3
"""Lyric videos for Cast devices with a screen.

Google's own Cast player has no lyrics view, so a TV gets a song with synced lyrics as a video: its
cover, and the lyrics moving past the line being sung. One picture is made per song and joined with
the original sound and with the instrumental.

    tv_lyrics.py              make every video that is missing or out of date
    tv_lyrics.py 12 99        only these songs
    tv_lyrics.py --check      say what there is to do

Videos go to <web root>/tv-lyrics, with a manifest.json that tells the senders which songs have one.

A Chromecast that starts in the middle of a video first plays through, silently and in real time, from
the key frame before. With one every STEP seconds and a start just after one it takes 4 s, not 10.
A video is out of date when its lyrics, title, artist, cover or sound changed, or DESIGN below.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from music_library import library, server_settings

REPO = Path(__file__).resolve().parent.parent
WEB = Path(server_settings().get('WEB_ROOT', '/var/www/html/others/music'))
OUT = WEB / 'tv-lyrics'
DESIGN = 2  # raise it when the picture or the encoding changes: every video is made again, under a new link

W, H = 1920, 1080
FONTS = Path(os.environ.get('TV_LYRICS_FONTS', '/mnt/c/Windows/Fonts'))
FONT, FONT_FILE = 'Microsoft YaHei', 'msyhbd.ttc'
EMOJI = re.compile(r'[\u266b\u266c\U0001f300-\U0001faff\ufe0f]+')  # no font here draws them
OTHER_FONTS = (  # for what that one lacks
    ('Malgun Gothic', 'malgunbd.ttf', re.compile(r'[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af♪∼]+')),  # Korean
    ('Segoe UI', 'segoeuib.ttf', re.compile(r'[\u0530-\u06ff\u10a0-\u10ff]+')),  # Armenian, Hebrew, Arabic, Georgian
)
COVER, COVER_X, COVER_Y = 570, 120, 165
LYRICS_X, LYRICS_Y, LYRICS_W = 1330, 510, 1060
SIZES, SMALL, GAP = (74, 64, 54, 46), .68, 40  # of the line being sung; the others; between lines
GREEN, WHITE = '&H60D71E&', '&HFFFFFF&'
STEP = 4  # seconds between the places a video can start from; the senders start there
LONGEST = 30 * 60  # seconds: longer ones are collections of songs, which one song's lyrics can't follow
MOVE = .26  # seconds to move on to the next line
PAUSE = 1.5  # a gap in the singing longer than this leaves no line lit
OVER = {1: 0x50, 2: 0x90, 3: 0xB8}  # how see-through a line is, by its distance from the current one


# ─── Lyrics ──────────────────────────────────────────────────────────────

def parse(paths):
    """The lyric files' lines, read by the app's own parser so that TV and page agree."""
    code = ("import { parseLrc } from './src/utils/lyricsTiming.ts'; import fs from 'node:fs';"
            "const paths = JSON.parse(fs.readFileSync(0, 'utf8'));"
            "console.log(JSON.stringify(paths.map(path => parseLrc(fs.readFileSync(path, 'utf8')))))")
    done = subprocess.run(['node', '--no-warnings', '--input-type=module', '-e', code], cwd=REPO, check=True,
                          input=json.dumps([str(path) for path in paths]), capture_output=True, text=True)
    return json.loads(done.stdout)


def blocks(lines, duration):
    """What is shown as one: {time, end, text, words}. Lines of one moment stay together; blank ones end the line before."""
    shown = []
    for line in lines:
        text = re.sub(r'\s+', ' ', EMOJI.sub('♪', line['text'])).strip()
        if line['time'] >= duration:
            break
        if shown and not shown[-1].get('closed'):
            shown[-1]['end'] = min(shown[-1]['end'], max(line['time'], shown[-1]['time']))
        if not text:
            if shown:
                shown[-1]['closed'] = True
        elif shown and shown[-1]['time'] == line['time']:
            shown[-1].update(text=shown[-1]['text'] + '\n' + text, words=None, end=line.get('endTime', duration))
        else:
            words = line.get('words') and [{**word, 'text': EMOJI.sub('♪', word['text'])} for word in line['words']]
            shown.append({'time': line['time'], 'end': line.get('endTime', duration), 'text': text, 'words': words})
    return shown


def wrap(text, width, measure):
    """Break text into the fewest rows that fit, about equally long; between words if they fit."""
    def rows(limit):
        pieces, joint = text.split(' '), ' '
        if any(measure(piece) > limit for piece in pieces):
            # Chinese may break anywhere, other words after a hyphen; else inside the word.
            pieces, joint = re.findall(r'[\u2e80-\uffff]|[^\s\-\u2e80-\uffff]+-*\s*|-+\s*|\s+', text), ''
            if any(measure(piece) > limit for piece in pieces):
                pieces = text
        result = []
        for piece in pieces:
            if result and measure(result[-1] + joint + piece) <= limit:
                result[-1] += joint + piece
            else:
                result.append(piece)
        return [row.strip() for row in result if row.strip()]
    best = rows(width)
    for part in range(95, 45, -5):
        narrower = rows(width * part / 100)
        if len(narrower) > len(best):
            break
        best = narrower
    return best


def fit(text, measure_at):
    """(size, rows) with the largest text that takes at most two rows for each line, or else what fits."""
    for size in SIZES:
        rows = [row for line in text.split('\n') for row in wrap(line, LYRICS_W, measure_at(size))]
        if len(rows) <= 2 * (text.count('\n') + 1):
            break
    return size, rows[:5]


def escape(text):
    text = text.replace('\\', '⧵').replace('{', '(').replace('}', ')')
    for name, _, letters in OTHER_FONTS:
        text = letters.sub(lambda found: f'{{\\fn{name}}}{found[0]}{{\\fn{FONT}}}', text)
    return text


def sung(block, rows, start):
    """A line whose words light up as they are sung."""
    breaks, at = set(), 0
    for row in rows[:-1]:
        at += len(row.replace(' ', ''))
        breaks.add(at)
    out, clock, seen = '', start, 0
    words = block['words']
    for index, word in enumerate(words):
        begin = max(clock, word['time'])
        end = max(begin, word.get('endTime', words[index + 1]['time'] if index + 1 < len(words) else block['end']))
        if begin - clock >= .01:
            out += f'{{\\k{round((begin - clock) * 100)}}}'
        out += f'{{\\kf{round((end - begin) * 100)}}}'
        for char in word['text']:
            if char.isspace():
                out += ' ' if seen and seen not in breaks else ''
                continue
            if seen in breaks:
                out += '\\N'
                breaks.discard(seen)
            out += escape(char)
            seen += 1
        clock = end
    return out


def stamp(seconds):
    centis = max(0, round(seconds * 100))
    return f'{centis // 360000}:{centis // 6000 % 60:02}:{centis // 100 % 60:02}.{centis % 100:02}'


def script(shown, duration, measure_at, line_height):
    """The moving lyrics, as an ASS subtitle file for ffmpeg to draw."""
    fits = [fit(block['text'], measure_at) for block in shown]
    moments = [(0, -1, False)]  # (from, current line, whether it is being sung)
    for index, block in enumerate(shown):
        following = shown[index + 1]['time'] if index + 1 < len(shown) else duration
        moments.append((block['time'], index, True))
        if following - block['end'] > PAUSE:
            moments.append((block['end'], index, False))

    def layout(current, singing):
        look = {}
        def height(index):
            if not 0 <= index < len(shown):
                return SIZES[0] * line_height
            size, rows = fits[index]
            return size * line_height * len(rows) * (1 if index == current else SMALL)
        for step, reach in ((1, 4), (-1, 3)):
            y = LYRICS_Y
            for index in range(current, current + step * (reach + 1), step):
                if index != current:
                    y += step * ((height(index - step) + height(index)) / 2 + GAP)
                if 0 <= index < len(shown) and 50 < y - height(index) / 2 and y + height(index) / 2 < H - 40:
                    lit = index == current and singing
                    look[index] = (round(y), 100 if index == current else round(SMALL * 100), GREEN if lit else WHITE,
                                   0 if lit else OVER.get(abs(index - current) or 1, 0xD0))
        return look

    events, before = [], {}
    for number, (start, current, singing) in enumerate(moments):
        end = moments[number + 1][0] if number + 1 < len(moments) else duration
        look = layout(current, singing)
        if stamp(end) == stamp(start):
            before = look
            continue
        ms = round(min(MOVE, end - start) * 1000)
        for index, (y, scale, colour, over) in look.items():
            size, rows = fits[index]
            was_y, was_scale, was_colour, was_over = before.get(index, (y + 60 if before else y, scale, colour, 0xFF if before else over))
            by_word = colour == GREEN and shown[index]['words']
            text = sung(shown[index], rows, start) if by_word else '\\N'.join(map(escape, rows))
            if by_word:
                was_colour = GREEN  # the words still to be sung take the second colour
            events.append(
                f'Dialogue: 0,{stamp(start)},{stamp(end)},L,,0,0,0,,{{\\an5\\move({LYRICS_X},{was_y},{LYRICS_X},{y},0,{ms})'
                f'\\fs{round(size * line_height)}\\fscx{was_scale}\\fscy{was_scale}\\1c{was_colour}\\2c{WHITE}\\1a&H{was_over:02X}&\\2a&H{was_over:02X}&'
                f'\\t(0,{ms},\\fscx{scale}\\fscy{scale}\\1c{colour}\\1a&H{over:02X}&\\2a&H{over:02X}&)}}{text}')
        before = look
    return f'''[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
Style: L,{FONT},60,&H00FFFFFF,&H00FFFFFF,&HA0000000,&H00000000,1,0,0,0,100,100,0,0,1,1.5,0,5,0,0,0,1

[Events]
Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
''' + '\n'.join(events) + '\n'


# ─── Picture ─────────────────────────────────────────────────────────────

def font(size, text=''):
    from PIL import ImageFont
    name = next((file for _, file, letters in OTHER_FONTS if letters.search(text) and (FONTS / file).is_file()), FONT_FILE)
    return ImageFont.truetype(str(FONTS / name), size)


def picture(poster, title, artist):
    """What stays still: the cover, title and artist over the cover blurred."""
    from PIL import Image, ImageDraw, ImageEnhance, ImageFilter
    try:
        cover = Image.open(poster).convert('RGB')
    except OSError:
        cover = Image.new('RGB', (600, 600), (52, 56, 62))
        note = ImageDraw.Draw(cover)  # two notes joined by a beam
        note.polygon(((219, 190), (395, 150), (395, 195), (219, 235)), fill=(120, 126, 134))
        for x, y in ((235, 385), (395, 345)):
            note.rectangle((x - 16, 200 if x < 300 else 160, x, y), fill=(120, 126, 134))
            note.ellipse((x - 76, y - 28, x, y + 28), fill=(120, 126, 134))
    side = min(cover.size)
    left, top = (cover.width - side) // 2, (cover.height - side) // 2
    cover = cover.crop((left, top, left + side, top + side))
    small = cover.resize((W // 4, W // 4)).crop((0, (W - H) // 8, W // 4, (W + H) // 8)).filter(ImageFilter.GaussianBlur(19))
    back = ImageEnhance.Brightness(small.resize((W, H), Image.BICUBIC)).enhance(.32)
    # A little grain keeps the dark shades from showing as bands.
    grain = Image.effect_noise((W, H), 5).convert('RGB')
    back = Image.blend(back, grain, .04)
    mask = Image.new('L', (COVER * 2, COVER * 2), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, COVER * 2 - 1, COVER * 2 - 1), 48, fill=255)
    back.paste(cover.resize((COVER, COVER), Image.LANCZOS), (COVER_X, COVER_Y), mask.resize((COVER, COVER), Image.LANCZOS))
    draw, middle, y = ImageDraw.Draw(back), COVER_X + COVER // 2, COVER_Y + COVER + 62
    for text, sizes, colour, limit in ((title, (56, 46, 38), 'white', 2), (artist, (38, 32), (190, 195, 200), 2)):
        if not text:
            continue
        for size in sizes:
            face = font(size, text)
            rows = wrap(text, COVER + 60, face.getlength)
            if len(rows) == 1:
                break
        for row in rows[:limit]:
            draw.text((middle, y), row, font=face, fill=colour, anchor='mm')
            y += round(size * 1.3)
        y += 14
    return back


# ─── Videos ──────────────────────────────────────────────────────────────

def run(*command):
    done = subprocess.run(['nice', '-n', '19', *map(str, command)], stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if done.returncode:
        raise RuntimeError(f'{command[0]}: {done.stderr.strip()[-400:]}')
    return done.stdout


def length(audio):
    return float(run('ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', audio))


def make(song):
    """Make a song's videos. Each takes its place only once it is whole."""
    with tempfile.TemporaryDirectory(prefix='tv-lyrics-') as temp:
        temp = Path(temp)
        (temp / 'fonts').mkdir()
        for name in (FONT_FILE, *(file for _, file, _ in OTHER_FONTS)):
            if (FONTS / name).is_file():
                (temp / 'fonts' / name).symlink_to(FONTS / name)
        duration = max(length(audio) for audio in song['audio'].values())
        shown = blocks(parse([song['lrc']])[0], duration)
        faces = {size: font(size) for size in SIZES}
        line_height = sum(faces[SIZES[0]].getmetrics()) / SIZES[0]  # ASS sizes a font by its full height
        (temp / 'lyrics.ass').write_text(script(shown, duration, lambda size: faces[size].getlength, line_height), encoding='utf8')
        picture(song['poster'], song['title'], song['artist']).save(temp / 'back.png')
        run('ffmpeg', '-v', 'error', '-y', '-filter_threads', '1', '-i', temp / 'back.png', '-vf',
            'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,loop=loop=-1:size=1:start=0,fps=25,setpts=N/25/TB,'
            f'ass={temp}/lyrics.ass:fontsdir={temp}/fonts',
            '-t', f'{duration:.2f}', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
            '-g', str(STEP * 25), '-keyint_min', str(STEP * 25), '-sc_threshold', '0', '-threads', '3',
            '-profile:v', 'high', '-level', '4.0', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
            temp / 'picture.mp4')
        for kind, audio in song['audio'].items():
            part = OUT / f'.{song["id"]}.{kind}.{os.getpid()}.mp4'
            try:
                run('ffmpeg', '-v', 'error', '-y', '-i', temp / 'picture.mp4', '-i', audio, '-map', '0:v', '-map', '1:a:0',
                    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2', '-shortest', '-map_metadata', '-1',
                    '-movflags', '+faststart', part)
                part.replace(OUT / filename(song['id'], kind))
            finally:
                part.unlink(missing_ok=True)


def filename(song_id, kind):
    return f'link.{song_id}{".karaoke" if kind == "karaoke" else ""}.mp4'


def signature(*parts):
    digest = hashlib.sha256()
    for part in parts:
        if isinstance(part, Path):
            info = part.stat() if part.is_file() else None
            part = f'{info.st_size}:{int(info.st_mtime)}' if info else 'none'
        digest.update(part if isinstance(part, bytes) else str(part).encode())
        digest.update(b'\0')
    return digest.hexdigest()[:10]


def read_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding='utf8'))
    except (OSError, ValueError):
        return default


def find_songs(ids=None):
    """Every song with synced lyrics, with what its videos are made of."""
    metadata = read_json(WEB / 'metadata.json', {}).get('songs', {})
    karaoke = set(read_json(WEB / 'karaoke/karaoke_manifest.json', {}).get('ids', []))
    wanted = ids if ids is not None else sorted({int(match[1]) for root in (WEB / 'synced', library.import_root / 'synced')
                                                 for path in root.glob('link.*.lrc') if (match := re.fullmatch(r'link\.(\d+)\.lrc', path.name))}, reverse=True)  # the newest songs first
    songs = []
    for song_id in wanted:
        lrc = next((path for path in (WEB / 'synced' / f'link.{song_id}.lrc', library.import_root / 'synced' / f'link.{song_id}.lrc') if path.is_file()), None)
        audio = {'songs': library.audio(song_id)}
        instrumental = WEB / 'karaoke' / f'link.{song_id}.instrumental.mp3'
        if song_id in karaoke and instrumental.is_file():
            audio['karaoke'] = instrumental
        if not lrc or not audio['songs'].is_file() or not re.search(rb'\[\d{1,2}:\d{2}', lrc.read_bytes()):
            continue
        known = metadata.get(str(song_id)) or library.imported.get(song_id) or {}
        if (known.get('duration') or 0) > LONGEST:
            continue
        song = {'id': song_id, 'lrc': lrc, 'audio': audio, 'poster': library.poster(song_id),
                'title': known.get('title') or f'Song {song_id}', 'artist': known.get('artist') or ''}
        song['signatures'] = {kind: signature(DESIGN, lrc.read_bytes(), song['title'], song['artist'], song['poster'], path)
                              for kind, path in audio.items()}
        songs.append(song)
    return songs


def outdated(song, manifest):
    return any(manifest.get(kind, {}).get(str(song['id'])) != value or not (OUT / filename(song['id'], kind)).is_file()
               for kind, value in song['signatures'].items())


def publish(change):
    """Change the manifest; another run may be at it too."""
    with open(OUT / '.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        manifest = {'songs': {}, 'karaoke': {}, **read_json(OUT / 'manifest.json', {}), 'step': STEP}
        change(manifest)
        part = OUT / f'.manifest.{os.getpid()}'
        part.write_text(json.dumps(manifest, separators=(',', ':')), encoding='utf8')
        part.replace(OUT / 'manifest.json')


def forget_gone(songs):
    """Remove the videos of songs that no longer have what they were made of."""
    current = {kind: {str(song['id']) for song in songs if kind in song['audio']} for kind in ('songs', 'karaoke')}
    def change(manifest):
        for kind, ids in current.items():
            for song_id in [known for known in manifest[kind] if known not in ids]:
                del manifest[kind][song_id]
                (OUT / filename(song_id, kind)).unlink(missing_ok=True)
                print(f'#{song_id}: {kind} video removed', flush=True)
    publish(change)


def main():
    parser = argparse.ArgumentParser(description='Lyric videos for Cast devices with a screen')
    parser.add_argument('ids', nargs='*', type=int)
    parser.add_argument('--jobs', type=int, default=3, help='songs at a time')
    parser.add_argument('--check', action='store_true', help='only say what there is to do')
    options = parser.parse_args()
    songs = find_songs(options.ids or None)
    manifest = read_json(OUT / 'manifest.json', {})
    todo = [song for song in songs if outdated(song, manifest)]
    print(f'{len(songs)} songs with synced lyrics, {len(todo)} to make', flush=True)
    if options.check:
        return 0
    if not (FONTS / FONT_FILE).is_file():
        print(f'ERROR: {FONTS / FONT_FILE} is missing; set TV_LYRICS_FONTS to a folder that has it', file=sys.stderr)
        return 1
    OUT.mkdir(exist_ok=True)
    if not options.ids and songs:
        forget_gone(songs)
    failed = 0
    with ThreadPoolExecutor(options.jobs) as pool:
        running = {pool.submit(make, song): song for song in todo}
        for count, future in enumerate(as_completed(running), 1):
            song = running[future]
            try:
                future.result()
                publish(lambda manifest: [manifest[kind].__setitem__(str(song['id']), value) for kind, value in song['signatures'].items()])
                print(f'{count}/{len(todo)} #{song["id"]} {song["title"]}', flush=True)
            except Exception as error:
                failed += 1
                print(f'{count}/{len(todo)} #{song["id"]} FAILED: {error}', file=sys.stderr, flush=True)
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
