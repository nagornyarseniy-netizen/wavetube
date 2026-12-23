// Всё, что относится к YouTube, кроме самого плеера:
// разбор ссылок, обложки, oEmbed и поиск через Data API v3.

const ID = /^[\w-]{11}$/;
const YT_LINK = /(?:https?:\/\/)?(?:[\w-]+\.)?(?:youtube(?:-nocookie)?\.com|youtu\.be)\/\S+/i;

export const isVideoId = (value) => typeof value === 'string' && ID.test(value);
export const watchUrl = (id) => 'https://www.youtube.com/watch?v=' + id;
export const searchUrl = (query) => 'https://www.youtube.com/results?search_query=' + encodeURIComponent(query);
export const thumb = (id, size = 'mqdefault') => `https://i.ytimg.com/vi/${id}/${size}.jpg`;

/** Возвращает { id, live } или null. live — подсказка из ссылки вида /live/ID. */
export function parseVideo(raw) {
  const text = String(raw || '').trim();
  if (ID.test(text)) return { id: text, live: false };

  const match = text.match(YT_LINK);
  if (!match) return null;

  let url;
  try {
    url = new URL(/^https?:/i.test(match[0]) ? match[0] : 'https://' + match[0]);
  } catch {
    return null;
  }

  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname.toLowerCase().endsWith('youtu.be')) {
    return ID.test(parts[0]) ? { id: parts[0], live: false } : null;
  }

  const v = url.searchParams.get('v');
  if (v && ID.test(v)) return { id: v, live: false };

  if (['live', 'shorts', 'embed', 'v'].includes(parts[0]) && ID.test(parts[1])) {
    return { id: parts[1], live: parts[0] === 'live' };
  }
  return null;
}

async function getJson(url, timeout = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const data = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, data };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Название и канал через oEmbed.
 * problem: 'notfound' | 'restricted' | 'ended' | 'network'
 */
export async function fetchMeta(id) {
  try {
    const { status, ok, data } = await getJson(
      'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(watchUrl(id))
    );
    if (ok && data && data.title) return { title: data.title, channel: data.author_name || 'YouTube' };
    // Для удалённых трансляций YouTube отвечает 200, но без названия.
    if (ok && data) return { problem: 'ended' };
    if (status === 400 || status === 404) return { problem: 'notfound' };
    if (status === 401 || status === 403) return { problem: 'restricted' };
    return { problem: 'network' };
  } catch {
    return { problem: 'network' };
  }
}

function decodeEntities(text) {
  const area = document.createElement('textarea');
  area.innerHTML = text || '';
  return area.value;
}

function searchErrorText(status, error) {
  const reasons = [
    ...((error && error.errors) || []).map((e) => e.reason),
    ...((error && error.details) || []).map((d) => d.reason)
  ].filter(Boolean).join(' ');

  if (/quota|rateLimit/i.test(reasons)) return 'Дневной лимит этого API-ключа исчерпан. Попробуйте завтра или добавьте трек по ссылке.';
  if (/keyInvalid|API_KEY_INVALID/i.test(reasons)) return 'Google не принял API-ключ. Проверьте его в настройках.';
  if (/accessNotConfigured|SERVICE_DISABLED/i.test(reasons)) return 'Для этого ключа не включён YouTube Data API v3. Включите его в Google Cloud.';
  if (/referer|API_KEY_HTTP_REFERRER_BLOCKED/i.test(reasons)) return 'Ключ не разрешён для этого сайта. Добавьте адрес плеера в ограничения ключа.';
  return 'YouTube вернул ошибку ' + status + '. Попробуйте ещё раз или проверьте API-ключ.';
}

/** Поиск видео. Бросает Error с готовым текстом для пользователя. */
export async function searchVideos(query, key) {
  const params = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    videoEmbeddable: 'true',
    videoCategoryId: '10',
    maxResults: '15',
    q: query,
    key
  });

  let res;
  try {
    res = await getJson('https://www.googleapis.com/youtube/v3/search?' + params);
  } catch {
    throw new Error('Нет связи с YouTube. Проверьте интернет и повторите поиск.');
  }
  if (!res.ok || !res.data) throw new Error(searchErrorText(res.status, res.data && res.data.error));

  return (res.data.items || [])
    .filter((item) => item.id && isVideoId(item.id.videoId))
    .map((item) => ({
      id: item.id.videoId,
      title: decodeEntities(item.snippet.title),
      channel: decodeEntities(item.snippet.channelTitle),
      live: item.snippet.liveBroadcastContent === 'live',
      duration: 0
    }));
}
