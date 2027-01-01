"""The lyric videos: what is shown when, how lines are broken, and which videos are made again."""
import json
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from music_library import MusicLibrary
import tv_lyrics

WIDE = lambda text: sum(10 if ord(char) > 0x2000 else 5 for char in text)
AT = lambda size: lambda text: WIDE(text) * size / 10


def line(time, text, **more):
    return {'time': time, 'text': text, **more}


class LyricTests(unittest.TestCase):
    def test_blank_lines_end_a_line_and_lines_of_one_moment_stay_together(self):
        shown = tv_lyrics.blocks([line(1, 'one'), line(5, ''), line(9, 'two'), line(9, 'zwei'), line(12, 'three'), line(300, 'late')], 20)
        self.assertEqual([(block['time'], block['end'], block['text']) for block in shown],
                         [(1, 5, 'one'), (9, 12, 'two\nzwei'), (12, 20, 'three')])

    def test_emoji_become_a_note(self):
        self.assertEqual([block['text'] for block in tv_lyrics.blocks([line(1, '🎶🎶'), line(2, 'la 🎵')], 9)], ['♪', 'la ♪'])

    def test_wrapping_keeps_words_whole_and_rows_even(self):
        self.assertEqual(tv_lyrics.wrap('短句', 100, WIDE), ['短句'])
        rows = tv_lyrics.wrap('the quick brown fox jumps over the dog', 120, WIDE)
        self.assertEqual(' '.join(rows), 'the quick brown fox jumps over the dog')
        self.assertEqual(len(rows), 2)
        self.assertLess(abs(WIDE(rows[0]) - WIDE(rows[1])), 40)
        rows = tv_lyrics.wrap('一' * 25, 100, WIDE)
        self.assertEqual((len(rows), ''.join(rows)), (3, '一' * 25))
        rows = tv_lyrics.wrap('lo-' * 12 + 'love me', 100, WIDE)
        self.assertTrue(all(WIDE(row) <= 100 for row in rows) and all(row.endswith('lo-') for row in rows[:-1]), rows)
        self.assertEqual(''.join(tv_lyrics.wrap('a' * 50, 100, WIDE)), 'a' * 50)

    def events(self, lines, duration=60):
        text = tv_lyrics.script(tv_lyrics.blocks(lines, duration), duration, AT, 1.3)
        found = re.findall(r'^Dialogue: 0,(\d+):(\d+):([\d.]+),(\d+):(\d+):([\d.]+),L,,0,0,0,,\{(.*?)\)\}(.*)$', text, re.M)
        return [(int(m[0]) * 3600 + int(m[1]) * 60 + float(m[2]), int(m[3]) * 3600 + int(m[4]) * 60 + float(m[5]), m[6], m[7]) for m in found]

    def lit(self, events, at):
        return [text for start, end, style, text in events if start <= at < end and tv_lyrics.GREEN in style.split('\\t(')[1]]

    def test_the_line_being_sung_is_lit_from_its_time_on(self):
        events = self.events([line(5, 'one'), line(10, 'two'), line(15, ''), line(30, 'three')])
        self.assertEqual([self.lit(events, at) for at in (0, 4.9, 5, 9.9, 10, 20, 30, 59)],
                         [[], [], ['one'], ['one'], ['two'], [], ['three'], ['three']])
        self.assertEqual({text for start, end, _, text in events if start == 0}, {'one', 'two', 'three'})  # shown before the singing

    def test_lines_at_once_and_an_empty_song_are_no_trouble(self):
        burst = [line(index * .002, f'credit {index}') for index in range(20)] + [line(8, '{odd} \\N text')]
        events = self.events(burst)
        self.assertEqual(self.lit(events, 9), ['(odd) ⧵N text'])
        self.assertTrue(all(start < end for start, end, _, _ in events))
        self.assertEqual(self.events([]), [])

    def test_korean_takes_the_font_that_has_it(self):
        self.assertEqual(self.lit(self.events([line(1, 'No 가지마 baby')]), 2), ['No {\\fnMalgun Gothic}가지마{\\fnMicrosoft YaHei} baby'])

    def test_words_light_up_at_their_times(self):
        words = [line(10, '我', endTime=10.5), line(11, '爱', endTime=11.5), line(11.5, '你 ', endTime=12), line(12, 'baby', endTime=13)]
        events = self.events([line(10, '我爱你 baby', words=words, endTime=13), line(14, 'next')])
        self.assertEqual(self.lit(events, 10), ['{\\kf50}我{\\k50}{\\kf50}爱{\\kf50}你 {\\kf100}baby'])

    def test_words_of_a_wrapped_line_break_where_the_line_does(self):
        text = '一二三四五六七八九十' * 3
        words = [line(10 + index, char, endTime=11 + index) for index, char in enumerate(text)]
        size, rows = tv_lyrics.fit(text, AT)
        self.assertGreater(len(rows), 1)
        sung = self.lit(self.events([line(10, text, words=words)]), 12)[0]
        self.assertEqual(re.sub(r'\{.*?\}', '', sung).split('\\N'), rows)

    def test_the_app_s_parser_reads_the_files(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'a.lrc'
            path.write_text('[offset:500]\n[00:01.00]一\n[00:03.00]二[00:04.00]三[00:05.00]\n', encoding='utf8')
            first, second = tv_lyrics.parse([path])[0]
        self.assertEqual((first['time'], first['text']), (.5, '一'))
        self.assertEqual([word['time'] for word in second['words']], [2.5, 3.5])


class VideoTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.web = Path(temp.name)
        for folder in ('synced', 'karaoke', 'data/poster'):
            (self.web / folder).mkdir(parents=True)
        self.library = MusicLibrary(self.web / 'data', self.web / 'none', self.web / 'none.db')
        for target, value in (('WEB', self.web), ('OUT', self.web / 'tv-lyrics'), ('library', self.library)):
            patcher = patch.object(tv_lyrics, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.sound = self.web / 'sound.mp3'
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=5', self.sound], check=True)
        for song in (1, 2, 3):
            (self.web / f'data/link.{song}.mp3').write_bytes(self.sound.read_bytes())
        (self.web / 'karaoke/link.1.instrumental.mp3').write_bytes(self.sound.read_bytes())
        (self.web / 'karaoke/karaoke_manifest.json').write_text('{"ids":[1]}')
        (self.web / 'metadata.json').write_text(json.dumps({'songs': {'1': {'title': '歌', 'artist': '人'}}}), encoding='utf8')
        for song, text in ((1, '[00:01.00]一\n'), (2, '[00:01.00]two\n'), (3, 'no times here')):
            (self.web / f'synced/link.{song}.lrc').write_text(text, encoding='utf8')

    def run_main(self, *args):
        with patch('sys.argv', ['tv_lyrics.py', *args]), patch('builtins.print'):
            return tv_lyrics.main()

    def manifest(self):
        return json.loads((self.web / 'tv-lyrics/manifest.json').read_text())

    def test_videos_are_made_once_and_again_when_something_changed(self):
        self.assertEqual(self.run_main(), 0)
        first = self.manifest()
        self.assertEqual((set(first['songs']), set(first['karaoke'])), ({'1', '2'}, {'1'}))  # 3 has no times
        made = sorted(path.name for path in (self.web / 'tv-lyrics').glob('*.mp4'))
        self.assertEqual(made, ['link.1.karaoke.mp4', 'link.1.mp4', 'link.2.mp4'])
        info = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json',
                               self.web / 'tv-lyrics/link.1.mp4'], capture_output=True, text=True, check=True)
        info = json.loads(info.stdout)
        self.assertEqual([stream['codec_name'] for stream in info['streams']], ['h264', 'aac'])
        keys = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v', '-skip_frame', 'nokey', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0',
                               self.web / 'tv-lyrics/link.1.mp4'], capture_output=True, text=True, check=True).stdout
        self.assertEqual([float(time.strip(',')) for time in keys.split()], [0, first['step']])
        self.assertEqual((info['streams'][0]['width'], info['streams'][0]['height']), (1920, 1080))
        self.assertAlmostEqual(float(info['format']['duration']), 5, delta=.2)

        with patch.object(tv_lyrics, 'make') as make:
            self.run_main()
            make.assert_not_called()
            (self.web / 'synced/link.1.lrc').write_text('[00:02.00]一\n', encoding='utf8')
            self.run_main()
            self.assertEqual([call.args[0]['id'] for call in make.call_args_list], [1])
        self.assertNotEqual(self.manifest()['songs']['1'], first['songs']['1'])

        (self.web / 'synced/link.2.lrc').unlink()
        with patch.object(tv_lyrics, 'make'):
            self.run_main()
        self.assertEqual(set(self.manifest()['songs']), {'1'})
        self.assertFalse((self.web / 'tv-lyrics/link.2.mp4').exists())

    def test_a_long_collection_of_songs_gets_no_video(self):
        for duration, ids in ((tv_lyrics.LONGEST + 1, [2]), (tv_lyrics.LONGEST, [2, 1])):
            (self.web / 'metadata.json').write_text(json.dumps({'songs': {'1': {'title': '精选', 'duration': duration}}}), encoding='utf8')
            self.assertEqual([song['id'] for song in tv_lyrics.find_songs()], ids)

    def test_a_song_that_fails_is_not_listed_and_the_others_go_on(self):
        (self.web / 'data/link.2.mp3').write_bytes(b'not music')
        self.assertEqual(self.run_main(), 1)
        self.assertEqual(set(self.manifest()['songs']), {'1'})
        self.assertEqual([path.name for path in (self.web / 'tv-lyrics').glob('.*.mp4')], [])


if __name__ == '__main__':
    unittest.main()
