"""Find cover art for a published Song Digging recording."""

from html.parser import HTMLParser
from http.client import HTTPException
from io import BytesIO
import json
from pathlib import Path
import re
import tempfile
import time
from urllib.error import URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

from PIL import Image, ImageOps

from poster_reuse import same_recording, valid_poster


SONG_LINKS = {
    'netease': (r'\d+', 'https://music.163.com/#/song?id={}'),
    'qq': (r'[A-Za-z0-9]+', 'https://y.qq.com/n/ryqq/songDetail/{}'),
    'kugou': (r'[A-Fa-f0-9]{32}', 'https://www.kugou.com/song/#hash={}'),
    'kuwo': (r'\d+', 'https://www.kuwo.cn/play_detail/{}'),
    'migu': (r'\d+', 'https://music.migu.cn/v3/music/song/{}'),
    'soda': (r'\d+', 'https://www.qishui.com/track/{}'),
}
COVER_DOMAINS = ('music.126.net', 'gtimg.cn', 'kugou.com', 'kuwo.cn', 'migu.cn', 'douyinpic.com', 'mzstatic.com')
ITUNES_SEARCH = 'https://itunes.apple.com/search'
MAX_IMAGE_BYTES = 8 * 1024 * 1024
USER_AGENT = 'Mozilla/5.0 (music-player poster lookup)'


class SongCards(HTMLParser):
    def __init__(self):
        super().__init__()
        self.songs = []

    def handle_starttag(self, tag, attrs):
        if tag != 'li':
            return
        attrs = dict(attrs)
        if 'song-card' not in (attrs.get('class') or '').split() or not attrs.get('data-cover'):
            return
        self.songs.append({
            'source': attrs.get('data-source'), 'source_id': attrs.get('data-id'),
            'title': attrs.get('data-name'), 'artist': attrs.get('data-artist'),
            'album': attrs.get('data-album'), 'duration': attrs.get('data-duration'),
            'cover': attrs['data-cover'],
        })


def provider_id(source, value):
    value = value or ''
    if source == 'migu':
        return value.split('|', 1)[0]
    return value.lower() if source == 'kugou' else value


def cover_url_allowed(url):
    try:
        parts = urlsplit(url)
        host = parts.hostname or ''
        return (parts.scheme in ('https', 'http') and parts.username is None and parts.port is None
                and any(host == domain or host.endswith('.' + domain) for domain in COVER_DOMAINS)
                and not re.search(r'default|placeholder|no[_-]?(?:cover|image)|blank\.gif', parts.path, re.I))
    except ValueError:
        return False


class CoverRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not cover_url_allowed(newurl):
            raise URLError('Unrecognized cover URL')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def read_url(url, limit, deadline, opener=urlopen):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError('Poster lookup timed out')
    with opener(Request(url, headers={'User-Agent': USER_AGENT}), timeout=min(9, remaining)) as response:
        data = bytearray()
        while time.monotonic() < deadline:
            chunk = response.read1(min(65536, limit + 1 - len(data)))
            if not chunk:
                return data
            data.extend(chunk)
            if len(data) > limit:
                raise ValueError('Poster response is too large')
        raise TimeoutError('Poster lookup timed out')


def save_cover(url, dest, deadline, *, force=False):
    if not cover_url_allowed(url):
        return False
    opener = build_opener(CoverRedirects()).open
    try:
        raw = read_url(url, MAX_IMAGE_BYTES, deadline, opener)
        with Image.open(BytesIO(raw)) as original:
            if min(original.size) < 120 or original.width * original.height > 24_000_000:
                return False
            image = ImageOps.exif_transpose(original).convert('RGB')
            image.thumbnail((800, 800), Image.Resampling.LANCZOS)
    except (HTTPException, OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        return False

    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=dest.parent, prefix=f'.{dest.name}.', delete=False) as handle:
        temporary = Path(handle.name)
    try:
        image.save(temporary, 'JPEG', quality=90, optimize=True)
        if not valid_poster(temporary) or (not force and valid_poster(dest)):
            return False
        temporary.chmod(0o644)
        temporary.replace(dest)
        return True
    finally:
        temporary.unlink(missing_ok=True)


class ImportedPosterSearch:
    def __init__(self, base_url, song):
        self.search_url = base_url.rstrip('/') + '/search'
        self.song = song
        self.query = f"{song['title']} {song['artist']}".strip()
        self.deadline = time.monotonic() + 35
        self.attempted = set()

    def search(self, query, sources):
        params = urlencode({'q': query, 'type': 'song', 'page_size': 50, 'sources': sources}, doseq=True)
        try:
            cards = SongCards()
            cards.feed(read_url(f'{self.search_url}?{params}', 3 * 1024 * 1024, self.deadline).decode('utf-8', errors='replace'))
            return [song for song in cards.songs if song['source'] in sources]
        except (HTTPException, OSError, ValueError):
            return []

    def from_catalogs(self, dest, *, force=False):
        source = self.song['source']
        sid = provider_id(source, self.song['source_id'])
        # Some providers omit the cover in search results but include it on the song page.
        pattern, link = SONG_LINKS.get(source, ('(?!)', ''))
        queries = []
        if re.fullmatch(pattern, sid):
            queries.append((link.format(sid), [source]))
        queries.extend((q, list(SONG_LINKS)) for q in dict.fromkeys((self.query, self.song['title'])))

        def original(hit):
            return hit['source'] == source and provider_id(source, hit['source_id']) == sid

        for query, sources in queries:
            hits = self.search(query, sources)
            matches = [h for h in hits if original(h) or same_recording(self.song, h)]
            matches.sort(key=lambda h: (not original(h), h['album'] != self.song.get('album')))
            for hit in matches:
                if len(self.attempted) >= 8:
                    return None
                if self.save(hit['cover'], dest, force=force):
                    return 'ORIGINAL PROVIDER' if original(hit) else f"MATCHED {hit['source'].upper()}"
        return None

    def from_itunes(self, dest, *, force=False):
        self.deadline = time.monotonic() + 12
        params = urlencode({'term': self.query, 'entity': 'song', 'limit': 15})
        try:
            data = json.loads(read_url(f'{ITUNES_SEARCH}?{params}', 1024 * 1024, self.deadline))
        except (HTTPException, OSError, ValueError):
            return False
        if not isinstance(data, dict) or not isinstance(data.get('results'), list):
            return False
        for result in data['results']:
            if not isinstance(result, dict):
                continue
            candidate = {key: result.get(name) for key, name in (
                ('title', 'trackName'), ('artist', 'artistName'), ('album', 'collectionName'))}
            millis = result.get('trackTimeMillis')
            if isinstance(millis, (int, float)):
                candidate['duration'] = millis / 1000
            cover = result.get('artworkUrl100')
            if cover and same_recording(self.song, candidate):
                if self.save(cover.replace('100x100bb.jpg', '600x600bb.jpg'), dest, force=force):
                    return True
        return False

    def save(self, url, dest, *, force):
        if url in self.attempted:
            return False
        self.attempted.add(url)
        return save_cover(url, dest, self.deadline, force=force)
