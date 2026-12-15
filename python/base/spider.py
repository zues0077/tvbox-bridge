"""TVBox Python Spider helpers used by ordinary catalogue and media sources."""
import hashlib
import json
import os
import re
from pathlib import Path

DEFAULT_USER_AGENT = (
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
    '(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
)


class Spider:
    def __init__(self):
        self._session = None
        self._cache_dir = Path(os.environ.get('TVBOX_PY_CACHE', '.'))

    def init(self, extend=''):
        return None

    @property
    def session(self):
        if getattr(self, '_session', None) is None:
            import requests
            self._session = requests.Session()
            self._session.headers['User-Agent'] = DEFAULT_USER_AGENT
        return self._session

    @session.setter
    def session(self, value):
        headers = getattr(value, 'headers', None)
        user_agent = headers.get('User-Agent') if headers is not None else None
        if headers is not None and (not user_agent or re.match(r'^python-requests(?:/|$)', user_agent, re.I)):
            headers['User-Agent'] = DEFAULT_USER_AGENT
        self._session = value

    def fetch(self, url, params=None, cookies=None, headers=None, timeout=10, **kwargs):
        return self.session.get(url, params=params, cookies=cookies, headers=headers, timeout=timeout, **kwargs)

    def post(self, url, data=None, json=None, cookies=None, headers=None, timeout=10, **kwargs):
        return self.session.post(url, data=data, json=json, cookies=cookies, headers=headers, timeout=timeout, **kwargs)

    def html(self, content):
        from lxml import etree
        return etree.HTML(content)

    def cleanText(self, text):
        return re.sub(r'\s+', ' ', str(text)).strip()

    def regStr(self, text, pattern, group=1):
        match = re.search(pattern, text)
        return match.group(group) if match else ''

    def removeHtml(self, text):
        return re.sub(r'<[^>]*>', '', str(text))

    def getProxyUrl(self, local=True):
        return os.environ.get('TVBOX_PY_PROXY', '')

    def _cache_file(self, key):
        directory = getattr(self, '_cache_dir', Path(os.environ.get('TVBOX_PY_CACHE', '.')))
        return directory / (hashlib.sha256(str(key).encode()).hexdigest() + '.json')

    def getCache(self, key):
        try:
            return json.loads(self._cache_file(key).read_text('utf-8'))
        except (OSError, ValueError):
            return None

    def setCache(self, key, value):
        file = self._cache_file(key)
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(json.dumps(value, ensure_ascii=False), 'utf-8')

    def delCache(self, key):
        self._cache_file(key).unlink(missing_ok=True)

    def log(self, message):
        print(message)

    def getDependence(self):
        return []

    def isVideoFormat(self, url):
        return bool(re.search(r'\.(?:m3u8|mp4|flv|mp3|m4a)(?:[?#]|$)', url, re.I))

    def manualVideoCheck(self):
        return False
