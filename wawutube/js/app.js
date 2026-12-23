import { load, save, remove } from './storage.js';
import { STARTER_TRACKS } from './tracks.js';
import { parseVideo, isVideoId, fetchMeta, searchVideos, searchUrl, watchUrl, thumb } from './youtube.js';
import { paletteFor } from './palette.js';

const $ = (id) => document.getElementById(id);
const app = $('app');

/* ============================================================
   Состояние
   ============================================================ */

function cleanTracks(list) {
  if (!Array.isArray(list)) return null;
  const seen = new Set();
  return list
    .filter((t) => t && isVideoId(t.id) && !seen.has(t.id) && seen.add(t.id))
    .map((t) => ({
      id: t.id,
      title: String(t.title || 'Видео ' + t.id),
      channel: String(t.channel || 'YouTube'),
      live: Boolean(t.live),
      duration: Number(t.duration) > 0 ? Number(t.duration) : 0
    }));
}

function cleanFavorites(list) {
  return new Set(Array.isArray(list) ? list.filter(isVideoId) : []);
}

function cleanVolume(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : 80;
}

const oneOf = (value, options) => (options.includes(value) ? value : options[0]);

const S = {
  queue: cleanTracks(load('queue', null)) || STARTER_TRACKS.map((t) => ({ ...t })),
  favorites: cleanFavorites(load('favorites', [])),
  currentId: load('current', null),
  volume: cleanVolume(load('volume', 80)),
  muted: load('muted', false) === true,
  shuffle: load('shuffle', false) === true,
  repeat: oneOf(load('repeat', 'off'), ['off', 'all', 'one']),
  mode: oneOf(load('mode', 'cover'), ['cover', 'video']),
  apiKey: String(load('apiKey', '') || ''),
  tab: 'now',
  filter: 'all',
  playing: false,
  loading: false,
  error: false,
  seeking: false,
  history: [], // что играло раньше, для кнопки «Назад» при перемешивании
  bag: [],     // ещё не сыгранные треки при перемешивании
  results: []
};
if (!S.queue.some((t) => t.id === S.currentId)) S.currentId = S.queue[0] ? S.queue[0].id : null;

const find = (id) => S.queue.find((t) => t.id === id);
const current = () => find(S.currentId);
const saveQueue = () => save('queue', S.queue);

/* ============================================================
   Мелкие помощники
   ============================================================ */

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const two = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

const setIcon = (node, name) => node.setAttribute('href', '#i-' + name);

let toastTimer = 0;
function toast(text, { action, onAction, ms = 2600 } = {}) {
  $('toastText').textContent = text;
  const btn = $('toastAction');
  btn.hidden = !action;
  btn.textContent = action || '';
  btn.onclick = action ? () => { $('toast').classList.remove('show'); onAction(); } : null;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), action ? 5000 : ms);
}

/** Ползунок, который слушается касания в любой точке, а не только за бегунок. */
function bindSlider(wrap, { onInput, onCommit }) {
  const input = wrap.querySelector('input');
  let dragging = false;

  const setFromPointer = (event) => {
    const box = wrap.getBoundingClientRect();
    const share = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    const min = Number(input.min);
    input.value = min + share * (Number(input.max) - min);
    paintSlider(input);
    onInput(Number(input.value));
  };
  const finish = () => {
    if (!dragging) return;
    dragging = false;
    wrap.classList.remove('drag');
    onCommit(Number(input.value));
  };

  wrap.addEventListener('pointerdown', (event) => {
    if (input.disabled || event.button !== 0) return;
    dragging = true;
    wrap.setPointerCapture(event.pointerId);
    wrap.classList.add('drag');
    setFromPointer(event);
  });
  wrap.addEventListener('pointermove', (event) => { if (dragging) setFromPointer(event); });
  wrap.addEventListener('pointerup', finish);
  wrap.addEventListener('pointercancel', finish);

  // Клавиатура и VoiceOver
  input.addEventListener('input', () => { paintSlider(input); onInput(Number(input.value)); });
  input.addEventListener('change', () => onCommit(Number(input.value)));
}

function paintSlider(input) {
  const min = Number(input.min);
  input.style.setProperty('--p', ((Number(input.value) - min) / (Number(input.max) - min)) * 100 + '%');
}

/* ============================================================
   Плеер YouTube
   ============================================================ */

let yt = null;
let ytReady = false;
let offline = false; // YouTube IFrame API не загрузился
let playWhenReady = false;
let loadedId = null; // какое видео сейчас загружено в iframe
let playCheck = 0;
let coverAfterTap = false; // вернуть обложку, когда видео запустят касанием
let apiTimer = 0;

function connectYouTube() {
  window.onYouTubeIframeAPIReady = createPlayer;
  const script = document.createElement('script');
  script.src = 'https://www.youtube.com/iframe_api';
  script.onerror = showNoConnection;
  document.head.append(script);
  apiTimer = setTimeout(() => { if (!ytReady) showNoConnection(); }, 20000);
}

function createPlayer() {
  loadedId = S.currentId;
  yt = new window.YT.Player('ytPlayer', {
    width: '100%',
    height: '100%',
    ...(loadedId ? { videoId: loadedId } : {}),
    playerVars: { playsinline: 1, controls: 1, rel: 0, iv_load_policy: 3, origin: location.origin },
    events: {
      onReady,
      onStateChange,
      onError: (event) => showVideoError(event.data),
      onAutoplayBlocked: askForTap
    }
  });
}

function onReady() {
  ytReady = true;
  clearTimeout(apiTimer);
  // Связь могла появиться уже после сообщения об ошибке подключения.
  offline = false;
  if (S.error) clearError();
  applyVolume();
  if (!S.currentId) return;
  if (playWhenReady) {
    playWhenReady = false;
    startCurrent();
  } else if (loadedId !== S.currentId) {
    loadedId = S.currentId;
    yt.cueVideoById(loadedId);
  }
}

function onStateChange({ data }) {
  const { PLAYING, PAUSED, ENDED, CUED } = window.YT.PlayerState;
  if (data === PLAYING) {
    clearTimeout(playCheck);
    if (S.error) clearError();
    if (coverAfterTap) {
      coverAfterTap = false;
      setMode('cover');
    }
    setPlayback(true, false);
    learnFromPlayer();
    tick();
  } else if (data === PAUSED) {
    clearTimeout(playCheck);
    setPlayback(false, false);
    tick();
  } else if (data === ENDED) {
    setPlayback(false, false);
    onEnded();
  } else if (data === CUED) {
    setPlayback(false, false);
  }
}

/** Загружает текущий трек и включает его. */
function startCurrent() {
  clearError();
  loadedId = S.currentId;
  yt.loadVideoById(loadedId);
  setPlayback(false, true);
  watchStart();
}

/**
 * Safari может не разрешить звук, пока не коснулись самого видео.
 * Если за несколько секунд ничего не началось, показываем плеер YouTube.
 */
function watchStart() {
  clearTimeout(playCheck);
  playCheck = setTimeout(() => {
    if (!S.loading) return;
    const { BUFFERING, PLAYING } = window.YT.PlayerState;
    const state = yt.getPlayerState();
    if (state === BUFFERING) watchStart();
    else if (state !== PLAYING) askForTap();
  }, 5000);
}

function askForTap() {
  clearTimeout(playCheck);
  if (S.error) return;
  setPlayback(false, false);
  coverAfterTap = coverAfterTap || S.mode === 'cover';
  setMode('video', { remember: false });
  setTab('now');
  toast('Нажмите ▶ прямо на видео: Safari ждёт касания, чтобы включить звук', { ms: 6500 });
}

function setPlayback(playing, loading) {
  S.playing = playing;
  S.loading = loading;
  app.toggleAttribute('data-playing', playing);
  app.toggleAttribute('data-loading', loading);
  const label = playing || loading ? 'Пауза' : 'Воспроизвести';
  for (const id of ['playBtn', 'miniPlay', 'coverBtn']) $(id).setAttribute('aria-label', label);
}

/** Уточняет данные трека по самому плееру: эфир это или запись, название, длина. */
function learnFromPlayer() {
  const track = current();
  // getVideoData не описан в документации, поэтому рассчитываем и на его отсутствие.
  const data = typeof yt.getVideoData === 'function' ? yt.getVideoData() : null;
  if (!track || !data || data.video_id !== track.id) return;

  let changed = false;
  if (typeof data.isLive === 'boolean' && data.isLive !== track.live) {
    track.live = data.isLive;
    changed = true;
  }
  if (data.title && track.title === 'Видео ' + track.id) {
    track.title = data.title;
    if (data.author) track.channel = data.author;
    changed = true;
  }
  if (changed) {
    saveQueue();
    renderNow();
    renderQueue();
  }
}

function tick() {
  const track = current();
  if (!ytReady || !track || track.live || S.seeking || loadedId !== track.id) return;
  const duration = yt.getDuration() || 0;
  if (duration > 0 && !track.duration && S.playing) {
    track.duration = Math.round(duration);
    saveQueue();
    renderQueue();
  }
  renderTime(yt.getCurrentTime() || 0, duration || track.duration);
}
setInterval(() => { if (S.playing) tick(); }, 500);

/* ---------- Ошибки ---------- */

function showError({ title, text, link, action, onAction }) {
  clearTimeout(playCheck);
  S.error = true;
  setPlayback(false, false);
  $('errTitle').textContent = title;
  $('errText').textContent = text;
  $('errOpen').hidden = !link;
  if (link) $('errOpen').href = link;
  $('errAction').textContent = action;
  $('errAction').onclick = onAction;
  $('stageError').hidden = false;
  $('stage').classList.add('has-error');
}

function clearError() {
  S.error = false;
  $('stageError').hidden = true;
  $('stage').classList.remove('has-error');
}

const EMBED_BLOCKED = ['Здесь не включается', 'YouTube не разрешил встроить это видео. Чаще всего так решает его владелец.'];
const VIDEO_ERRORS = {
  2: ['Неверный ID видео', 'YouTube не распознал этот трек.'],
  5: ['Видео не запустилось', 'Встроенный плеер YouTube не смог его воспроизвести.'],
  100: ['Видео недоступно', 'Его удалили или сделали приватным.'],
  101: EMBED_BLOCKED,
  150: EMBED_BLOCKED,
  153: ['YouTube не принял запрос', 'Браузер не передал адрес сайта. Отключите блокировщики и обновите страницу.']
};

function showVideoError(code) {
  if (!S.currentId) return;
  const [title, text] = VIDEO_ERRORS[code] || ['Не удалось включить', 'YouTube вернул ошибку ' + code + '.'];
  showError({ title, text, link: watchUrl(S.currentId), action: 'Следующий трек', onAction: next });
  if (!nowVisible()) toast(title + '. ' + text, { ms: 4500 });
}

function showNoConnection() {
  clearTimeout(apiTimer);
  offline = true;
  playWhenReady = false;
  showError({
    title: 'Нет связи с YouTube',
    text: 'Проверьте интернет или VPN и попробуйте снова.',
    link: null,
    action: 'Повторить',
    onAction: () => location.reload()
  });
}

/* ============================================================
   Управление воспроизведением
   ============================================================ */

function setCurrent(id) {
  S.currentId = id;
  S.bag = S.bag.filter((item) => item !== id);
  save('current', id);
  if (!offline) clearError();
  renderNow();
  renderQueue();
}

function playTrack(id, { remember = true } = {}) {
  if (!find(id)) return;
  if (remember && S.currentId && S.currentId !== id) S.history = [...S.history.slice(-49), S.currentId];
  setCurrent(id);
  if (ytReady) {
    startCurrent();
  } else if (offline) {
    toast('Нет связи с YouTube. Проверьте интернет или VPN');
  } else {
    playWhenReady = true;
    setPlayback(false, true);
  }
}

function togglePlay() {
  if (!S.currentId) return setTab('youtube');
  if (!ytReady) {
    if (S.error) return location.reload();
    playWhenReady = !playWhenReady;
    return setPlayback(false, playWhenReady);
  }
  if (S.playing || S.loading) {
    clearTimeout(playCheck);
    setPlayback(false, false);
    yt.pauseVideo();
  } else if (S.error || loadedId !== S.currentId) {
    startCurrent();
  } else {
    yt.playVideo();
    setPlayback(false, true);
    watchStart();
  }
}

function shuffled(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const refillBag = () => { S.bag = shuffled(S.queue.map((t) => t.id).filter((id) => id !== S.currentId)); };

/** Следующий трек. wrap: начать очередь сначала, когда она закончилась. */
function peekNext(wrap) {
  if (!S.queue.length) return null;
  if (S.shuffle) {
    if (!S.bag.length && wrap) refillBag();
    return S.bag[0] || (wrap ? S.currentId : null);
  }
  const i = S.queue.findIndex((t) => t.id === S.currentId);
  if (S.queue[i + 1]) return S.queue[i + 1].id;
  return wrap ? S.queue[0].id : null;
}

function next() {
  const id = peekNext(true);
  if (id) playTrack(id);
}

function prev() {
  const track = current();
  if (!track) return;
  if (ytReady && !S.error && !track.live && loadedId === track.id && yt.getCurrentTime() > 4) {
    yt.seekTo(0, true);
    renderTime(0, yt.getDuration() || track.duration);
    return;
  }
  if (S.shuffle) {
    while (S.history.length) {
      const id = S.history.pop();
      if (!find(id)) continue;
      S.bag.unshift(track.id);
      return playTrack(id, { remember: false });
    }
  }
  const i = S.queue.findIndex((t) => t.id === track.id);
  playTrack(S.queue[(i - 1 + S.queue.length) % S.queue.length].id, { remember: false });
}

function onEnded() {
  if (S.repeat === 'one') return startCurrent();
  const id = peekNext(S.repeat === 'all');
  if (id) playTrack(id);
  else toast('Очередь закончилась');
}

function applyVolume() {
  if (!ytReady) return;
  yt.setVolume(S.volume);
  if (S.muted) yt.mute();
  else yt.unMute();
}

/* ============================================================
   Очередь и избранное
   ============================================================ */

function addTrack(track, play) {
  if (find(track.id)) {
    if (play) { playTrack(track.id); setTab('now'); }
    else toast('Этот трек уже в очереди');
    return;
  }
  S.queue.push({ ...track });
  if (S.shuffle) S.bag.splice(Math.floor(Math.random() * (S.bag.length + 1)), 0, track.id);
  saveQueue();

  if (play) {
    playTrack(track.id);
    setTab('now');
    return;
  }
  if (!S.currentId) selectWithoutPlaying(track.id);
  else { renderQueue(); renderUpNext(); }
  toast('Добавлено в очередь');
}

/** Делает трек текущим, но не включает звук. */
function selectWithoutPlaying(id) {
  playWhenReady = false;
  clearTimeout(playCheck);
  setPlayback(false, false);
  setCurrent(id);
  if (!ytReady) return;
  loadedId = id;
  if (id) yt.cueVideoById(id);
  else yt.stopVideo();
}

function removeTrack(id) {
  const index = S.queue.findIndex((t) => t.id === id);
  if (index < 0) return;
  const [track] = S.queue.splice(index, 1);
  S.bag = S.bag.filter((item) => item !== id);
  saveQueue();

  if (id === S.currentId) {
    const following = S.queue[index] || S.queue[0];
    if (following && (S.playing || S.loading)) playTrack(following.id, { remember: false });
    else selectWithoutPlaying(following ? following.id : null);
  } else {
    renderQueue();
    renderUpNext();
  }

  toast('Трек удалён', {
    action: 'Вернуть',
    onAction: () => {
      if (find(id)) return;
      S.queue.splice(Math.min(index, S.queue.length), 0, track);
      if (S.shuffle) S.bag.push(id);
      saveQueue();
      if (!S.currentId) selectWithoutPlaying(id);
      else { renderQueue(); renderUpNext(); }
    }
  });
}

function toggleFavorite(id) {
  if (!id) return;
  if (S.favorites.has(id)) S.favorites.delete(id);
  else S.favorites.add(id);
  save('favorites', [...S.favorites]);
  renderFavorite();
  renderQueue();
}

function restoreStarter() {
  const missing = STARTER_TRACKS.filter((t) => !find(t.id));
  if (!missing.length) return toast('Все стартовые треки уже в очереди');
  S.queue.push(...missing.map((t) => ({ ...t })));
  if (S.shuffle) S.bag = shuffled([...S.bag, ...missing.map((t) => t.id)]);
  saveQueue();
  if (!S.currentId) selectWithoutPlaying(S.queue[0].id);
  else { renderQueue(); renderUpNext(); }
  toast('Стартовые треки в очереди');
}

/* ============================================================
   Отрисовка
   ============================================================ */

function renderNow() {
  const track = current();
  $('title').textContent = track ? track.title : 'Очередь пуста';
  $('channel').textContent = track ? track.channel : 'Добавьте трек на вкладке YouTube';
  document.title = track ? track.title + ' — WaveTube' : 'WaveTube — музыка с YouTube';

  $('coverLive').hidden = !(track && track.live);
  $('progress').classList.toggle('live', Boolean(track && track.live));
  $('seek').disabled = !track || track.live;
  $('openYt').hidden = !track;
  if (track) $('openYt').href = watchUrl(track.id);
  for (const id of ['favBtn', 'prevBtn', 'nextBtn']) $(id).disabled = !track;

  $('mini').classList.toggle('off', !track);
  if (track) {
    $('miniThumb').src = thumb(track.id);
    $('miniTitle').textContent = track.title;
    $('miniChannel').textContent = track.channel;
  }

  if (shownId !== S.currentId) {
    shownId = S.currentId;
    renderTime(0, track ? track.duration : 0);
    renderCover(track);
    renderGlow(track);
  }
  renderFavorite();
  renderUpNext();
}
let shownId; // undefined до первой отрисовки, чтобы она всегда сработала

function renderCover(track) {
  const img = $('cover');
  img.classList.remove('letterbox');
  img.hidden = !track;
  if (!track) return img.removeAttribute('src');

  // Сразу показываем маленькую обложку, затем заменяем крупной.
  img.src = thumb(track.id);
  const swap = (src, letterbox) => {
    if (S.currentId !== track.id) return;
    img.src = src;
    img.classList.toggle('letterbox', letterbox);
  };
  const fallback = () => swap(thumb(track.id, 'hqdefault'), true);
  const big = new Image();
  // Если крупной обложки нет, YouTube присылает серую заглушку 120×90.
  big.onload = () => (big.naturalWidth > 320 ? swap(big.src, false) : fallback());
  big.onerror = fallback;
  big.src = thumb(track.id, 'maxresdefault');
}

const glowLayers = [...document.querySelectorAll('.glow')];
let glowIndex = 0;
async function renderGlow(track) {
  const id = track ? track.id : null;
  const { h1, s1, h2, s2 } = await paletteFor(id);
  if (id !== S.currentId) return;
  const old = glowLayers[glowIndex];
  glowIndex = 1 - glowIndex;
  const layer = glowLayers[glowIndex];
  layer.style.setProperty('--g1', `hsl(${h1} ${s1}% 42% / .72)`);
  layer.style.setProperty('--g2', `hsl(${h2} ${s2}% 38% / .62)`);
  layer.style.setProperty('--g3', `hsl(${h1} ${s1}% 26% / .6)`);
  layer.classList.add('on');
  old.classList.remove('on');
  document.documentElement.style.setProperty('--accent', `hsl(${h1} ${Math.min(95, s1 + 20)}% 74%)`);
}

function renderTime(position, duration) {
  const seek = $('seek');
  seek.value = duration > 0 ? Math.min(1000, (position / duration) * 1000) : 0;
  paintSlider(seek);
  const total = duration > 0 ? formatTime(duration) : '–:––';
  $('timeNow').textContent = formatTime(position);
  $('timeTotal').textContent = total;
  seek.setAttribute('aria-valuetext', formatTime(position) + ' из ' + total);
}

function renderFavorite() {
  const on = S.favorites.has(S.currentId);
  $('favBtn').classList.toggle('fav', on);
  $('favBtn').setAttribute('aria-pressed', on);
}

function renderUpNext() {
  let text = 'конец очереди';
  if (S.repeat === 'one') text = 'этот же трек';
  else {
    const track = find(peekNext(S.repeat === 'all'));
    if (track) text = track.title;
  }
  $('upNextTitle').textContent = text;
}

function renderModes() {
  $('shuffleBtn').toggleAttribute('data-on', S.shuffle);
  $('shuffleBtn').setAttribute('aria-pressed', S.shuffle);
  $('repeatBtn').toggleAttribute('data-on', S.repeat !== 'off');
  $('repeatOne').hidden = S.repeat !== 'one';
  $('repeatBtn').setAttribute('aria-label', { off: 'Повтор выключен', all: 'Повтор очереди', one: 'Повтор одного трека' }[S.repeat]);
}

function renderVolume() {
  const vol = $('vol');
  vol.value = S.muted ? 0 : S.volume;
  paintSlider(vol);
  const silent = S.muted || S.volume === 0;
  setIcon($('muteIcon'), silent ? 'muted' : 'volume');
  $('muteBtn').setAttribute('aria-pressed', S.muted);
  $('muteBtn').setAttribute('aria-label', S.muted ? 'Включить звук' : 'Выключить звук');
}

function buildRow(track, { subtitle, a, b }) {
  const row = $('rowTpl').content.firstElementChild.cloneNode(true);
  row.dataset.id = track.id;
  row.querySelector('img').src = thumb(track.id);
  row.querySelector('.row-text b').textContent = track.title;
  row.querySelector('.tag-live').hidden = !track.live;
  row.querySelector('.row-sub > i').textContent = subtitle;
  [['.row-a', a], ['.row-b', b]].forEach(([selector, spec]) => {
    const btn = row.querySelector(selector);
    if (!spec) return btn.remove();
    btn.dataset.act = spec.act;
    btn.setAttribute('aria-label', spec.label);
    if (spec.on) btn.classList.add('fav');
    setIcon(btn.querySelector('use'), spec.icon);
  });
  return row;
}

const EMPTY = {
  all: ['Очередь пуста', 'Добавьте трек по ссылке или верните стартовую подборку.'],
  fav: ['Пока нет избранного', 'Нажмите на сердечко у трека, и он появится здесь.'],
  live: ['Нет прямых эфиров', 'Добавьте ссылку на трансляцию с YouTube.']
};

function renderQueue() {
  const rows = S.queue.filter((t) =>
    S.filter === 'fav' ? S.favorites.has(t.id) : S.filter === 'live' ? t.live : true
  );
  $('queueList').replaceChildren(...rows.map((track) => {
    const fav = S.favorites.has(track.id);
    const row = buildRow(track, {
      subtitle: track.channel + (!track.live && track.duration ? ' · ' + formatTime(track.duration) : ''),
      a: { act: 'fav', icon: 'heart', on: fav, label: fav ? 'Убрать из избранного' : 'В избранное' },
      b: { act: 'remove', icon: 'close', label: 'Удалить из очереди' }
    });
    if (track.id === S.currentId) {
      row.classList.add('current');
      row.querySelector('.row-main').setAttribute('aria-current', 'true');
    }
    return row;
  }));
  $('queueEmpty').hidden = rows.length > 0;
  [$('emptyTitle').textContent, $('emptyText').textContent] = EMPTY[S.filter];
  $('emptyAdd').hidden = S.filter === 'fav' && S.queue.length > 0;
  renderResults();
}

function renderResults() {
  $('searchList').replaceChildren(...S.results.map((track) => {
    const added = Boolean(find(track.id));
    return buildRow(track, {
      subtitle: track.channel,
      a: { act: 'add', icon: added ? 'check' : 'plus', on: added, label: added ? 'Уже в очереди' : 'Добавить в очередь' }
    });
  }));
}

function setMode(mode, { remember = true } = {}) {
  S.mode = mode;
  if (remember) save('mode', mode);
  app.dataset.mode = mode;
  $('coverBtn').tabIndex = mode === 'cover' ? 0 : -1;
  for (const btn of $('modeSwitch').children) btn.setAttribute('aria-pressed', btn.dataset.mode === mode);
}

/** На компьютере «Сейчас» видно всегда, а справа — панель очереди или YouTube. */
const desktop = window.matchMedia('(min-width: 1100px) and (min-height: 620px)');
let panelTab = 'queue';

function setTab(tab) {
  if (tab !== 'now') panelTab = tab;
  S.tab = tab;
  const wide = desktop.matches;
  app.dataset.tab = tab;
  for (const name of ['now', 'queue', 'youtube']) {
    const view = $('view-' + name);
    const shown = name === tab || (wide && (name === 'now' || name === panelTab));
    view.classList.toggle('active', shown);
    view.inert = !shown;
  }
  const currentTab = wide ? panelTab : tab;
  for (const btn of $('tabbar').children) {
    if (btn.dataset.tab === currentTab) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
  $('modeSwitch').hidden = !wide && tab !== 'now';
  $('topTitle').hidden = wide || tab === 'now';
  $('topTitle').textContent = tab === 'queue' ? 'Очередь' : 'YouTube';
}

const nowVisible = () => $('view-now').classList.contains('active');

/* ============================================================
   Таймер сна
   ============================================================ */

let sleepAt = 0;
let sleepMinutes = 0;
let sleepTimer = 0;

function setSleep(minutes) {
  clearInterval(sleepTimer);
  sleepMinutes = minutes;
  sleepAt = minutes ? Date.now() + minutes * 60000 : 0;
  if (minutes) sleepTimer = setInterval(checkSleep, 1000);
  renderSleep();
}

function checkSleep() {
  if (!sleepAt) return;
  if (Date.now() < sleepAt) return renderSleep();
  setSleep(0);
  playWhenReady = false;
  clearTimeout(playCheck);
  if (ytReady && !S.error) yt.pauseVideo();
  if (!S.error) setPlayback(false, false);
  toast('Таймер сна: музыка на паузе', { ms: 5000 });
}

function renderSleep() {
  const left = sleepAt ? formatTime(Math.ceil((sleepAt - Date.now()) / 1000)) : '';
  $('sleepLeft').hidden = !left;
  $('sleepLeft').textContent = left;
  $('sleepBtn').classList.toggle('on', Boolean(left));
  $('sleepBtn').setAttribute('aria-label', left ? 'Таймер сна включён' : 'Таймер сна');
  $('sleepOff').hidden = !left;
  $('sleepMsg').textContent = left ? 'До паузы осталось ' + left + '.' : 'Музыка встанет на паузу через выбранное время.';
  for (const btn of $('sleepOptions').children) btn.setAttribute('aria-pressed', Number(btn.dataset.min) === sleepMinutes);
}

/* ============================================================
   Вкладка YouTube: добавление и поиск
   ============================================================ */

const ADD_HINT = 'Подходят обычные ссылки, youtu.be, live и shorts.';
const META_PROBLEMS = {
  restricted: 'Видео приватное или закрыто для других плееров. Его можно добавить вручную, но слушать, скорее всего, придётся на YouTube.',
  ended: 'YouTube не отдал название: возможно, трансляция завершена или удалена. Можно ввести его вручную.',
  network: 'Не удалось получить название. Введите его сами и нажмите кнопку ещё раз.'
};
let manualId = null; // для какого видео открыт ручной ввод

function setMsg(node, text, bad = false) {
  node.textContent = text;
  node.classList.toggle('bad', bad);
}

function closeManual() {
  manualId = null;
  $('manual').hidden = true;
  $('manualTitle').value = '';
  $('manualChannel').value = '';
}

async function onAdd(event) {
  event.preventDefault();
  const form = $('addForm');
  if (form.dataset.busy) return;
  const play = !event.submitter || event.submitter.value === 'play';
  const parsed = parseVideo($('addUrl').value);
  if (!parsed) {
    closeManual();
    return setMsg($('addMsg'), 'Это не похоже на ссылку YouTube. Скопируйте её через «Поделиться» в YouTube.', true);
  }

  const track = { id: parsed.id, title: '', channel: '', live: parsed.live, duration: 0 };
  if (manualId === parsed.id) {
    track.title = $('manualTitle').value.trim() || 'Видео ' + parsed.id;
    track.channel = $('manualChannel').value.trim() || 'YouTube';
  } else if (!find(parsed.id)) {
    form.dataset.busy = '1';
    setMsg($('addMsg'), 'Получаем название…');
    const buttons = form.querySelectorAll('button');
    buttons.forEach((btn) => { btn.disabled = true; });
    const meta = await fetchMeta(parsed.id);
    buttons.forEach((btn) => { btn.disabled = false; });
    delete form.dataset.busy;

    if (meta.problem === 'notfound') {
      closeManual();
      return setMsg($('addMsg'), 'Такого видео на YouTube нет. Проверьте ссылку.', true);
    }
    if (meta.problem) {
      manualId = parsed.id;
      $('manual').hidden = false;
      return setMsg($('addMsg'), META_PROBLEMS[meta.problem], true);
    }
    track.title = meta.title;
    track.channel = meta.channel;
  }

  $('addUrl').value = '';
  closeManual();
  setMsg($('addMsg'), ADD_HINT);
  if (document.activeElement) document.activeElement.blur(); // убирает клавиатуру
  addTrack(track, play);
}

function renderSearchHint() {
  $('searchBtn').textContent = S.apiKey ? 'Найти' : 'Искать на YouTube';
  setMsg($('searchMsg'), S.apiKey
    ? 'Результаты появятся здесь.'
    : 'Поиск откроется на YouTube. Скопируйте там ссылку и вставьте её выше. С API-ключом результаты появятся прямо здесь.');
}

let searchRun = 0;
async function onSearch(event) {
  event.preventDefault();
  const query = $('searchInput').value.trim();
  if (!query) return $('searchInput').focus();
  if (!S.apiKey) {
    window.open(searchUrl(query), '_blank', 'noopener');
    return;
  }

  $('searchInput').blur();
  const run = ++searchRun;
  S.results = [];
  renderResults();
  setMsg($('searchMsg'), 'Ищем…');
  try {
    const results = await searchVideos(query, S.apiKey);
    if (run !== searchRun) return;
    S.results = results;
    renderResults();
    setMsg($('searchMsg'), results.length ? 'Нажмите на трек, чтобы включить его.' : 'Ничего не нашлось. Попробуйте другой запрос.');
  } catch (error) {
    if (run === searchRun) setMsg($('searchMsg'), error.message, true);
  }
}

function setApiKey(key) {
  S.apiKey = key;
  const stored = key ? save('apiKey', key) : (remove('apiKey'), true);
  searchRun++;
  S.results = [];
  renderResults();
  renderSearchHint();
  $('keyClear').hidden = !key;
  $('settingsSheet').close();
  toast(!key ? 'API-ключ удалён' : stored ? 'API-ключ сохранён' : 'Ключ будет работать до закрытия страницы');
}

function openSettings() {
  $('keyInput').value = S.apiKey;
  $('keyClear').hidden = !S.apiKey;
  $('settingsSheet').showModal();
}

/* ============================================================
   События
   ============================================================ */

$('playBtn').addEventListener('click', togglePlay);
$('miniPlay').addEventListener('click', togglePlay);
$('coverBtn').addEventListener('click', togglePlay);
$('nextBtn').addEventListener('click', next);
$('miniNext').addEventListener('click', next);
$('prevBtn').addEventListener('click', prev);
$('favBtn').addEventListener('click', () => toggleFavorite(S.currentId));

$('shuffleBtn').addEventListener('click', () => {
  S.shuffle = !S.shuffle;
  S.history = [];
  if (S.shuffle) refillBag();
  else S.bag = [];
  save('shuffle', S.shuffle);
  renderModes();
  renderUpNext();
  toast(S.shuffle ? 'Треки перемешаны' : 'Треки идут по порядку');
});

$('repeatBtn').addEventListener('click', () => {
  S.repeat = { off: 'all', all: 'one', one: 'off' }[S.repeat];
  save('repeat', S.repeat);
  renderModes();
  renderUpNext();
  toast({ off: 'Повтор выключен', all: 'Повтор очереди', one: 'Повтор одного трека' }[S.repeat]);
});

bindSlider($('seekSlider'), {
  onInput: (value) => {
    S.seeking = true;
    const track = current();
    const duration = (ytReady && yt.getDuration()) || (track && track.duration) || 0;
    $('timeNow').textContent = formatTime((value / 1000) * duration);
  },
  onCommit: (value) => {
    S.seeking = false;
    const track = current();
    if (!ytReady || !track || track.live || S.error) return renderTime(0, track ? track.duration : 0);
    const duration = yt.getDuration() || track.duration;
    if (!duration) return renderTime(0, 0);
    const position = (value / 1000) * duration;
    yt.seekTo(position, true);
    renderTime(position, duration);
  }
});

bindSlider($('volSlider'), {
  onInput: (value) => {
    S.volume = Math.round(value);
    S.muted = false;
    applyVolume();
    renderVolume();
  },
  onCommit: () => { save('volume', S.volume); save('muted', S.muted); }
});

$('muteBtn').addEventListener('click', () => {
  S.muted = !S.muted;
  if (!S.muted && S.volume === 0) S.volume = 50;
  save('muted', S.muted);
  save('volume', S.volume);
  applyVolume();
  renderVolume();
});

$('modeSwitch').addEventListener('click', (event) => {
  const btn = event.target.closest('button');
  if (!btn) return;
  coverAfterTap = false;
  setMode(btn.dataset.mode);
});
$('tabbar').addEventListener('click', (event) => {
  const btn = event.target.closest('button');
  if (btn) setTab(btn.dataset.tab);
});
$('miniOpen').addEventListener('click', () => setTab('now'));
$('upNext').addEventListener('click', () => setTab('queue'));
$('emptyAdd').addEventListener('click', () => setTab('youtube'));
$('restoreBtn').addEventListener('click', restoreStarter);

$('filters').addEventListener('click', (event) => {
  const btn = event.target.closest('button');
  if (!btn) return;
  S.filter = btn.dataset.filter;
  for (const item of $('filters').children) item.setAttribute('aria-pressed', item === btn);
  renderQueue();
});

$('queueList').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-act]');
  if (!btn) return;
  const { id } = btn.closest('.row').dataset;
  if (btn.dataset.act === 'fav') toggleFavorite(id);
  else if (btn.dataset.act === 'remove') removeTrack(id);
  else if (id === S.currentId) togglePlay();
  else playTrack(id);
});

$('searchList').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-act]');
  if (!btn) return;
  const track = S.results.find((t) => t.id === btn.closest('.row').dataset.id);
  if (track) addTrack(track, btn.dataset.act === 'play');
});

$('addForm').addEventListener('submit', onAdd);
$('addUrl').addEventListener('input', () => {
  closeManual();
  setMsg($('addMsg'), ADD_HINT);
});
$('searchForm').addEventListener('submit', onSearch);
$('keyBtn').addEventListener('click', openSettings);
$('settingsBtn').addEventListener('click', openSettings);
$('keyForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const key = $('keyInput').value.trim();
  if (key) setApiKey(key);
  else $('keyInput').focus();
});
$('keyClear').addEventListener('click', () => setApiKey(''));

$('sleepBtn').addEventListener('click', () => { renderSleep(); $('sleepSheet').showModal(); });
$('sleepOptions').addEventListener('click', (event) => {
  const btn = event.target.closest('button');
  if (!btn) return;
  setSleep(Number(btn.dataset.min));
  $('sleepSheet').close();
  toast('Пауза через ' + btn.dataset.min + ' минут');
});
$('sleepOff').addEventListener('click', () => {
  setSleep(0);
  $('sleepSheet').close();
  toast('Таймер сна выключен');
});

for (const sheet of document.querySelectorAll('.sheet')) {
  sheet.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) return sheet.close();
    if (event.target !== sheet) return;
    // Клик по самому dialog бывает и по затемнению, и по его полям.
    const box = sheet.getBoundingClientRect();
    const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    if (!inside) sheet.close();
  });
}

/* ---------- Компьютер: горячие клавиши, установка, смена ширины окна ---------- */

function seekBy(seconds) {
  const track = current();
  if (!ytReady || !track || track.live || S.error || loadedId !== track.id) return;
  const duration = yt.getDuration() || track.duration;
  if (!duration) return;
  const position = Math.min(duration - 1, Math.max(0, (yt.getCurrentTime() || 0) + seconds));
  yt.seekTo(position, true);
  renderTime(position, duration);
}

function changeVolume(step) {
  if ($('volSlider').hidden) return;
  S.volume = cleanVolume((S.muted ? 0 : S.volume) + step);
  S.muted = false;
  applyVolume();
  renderVolume();
  save('volume', S.volume);
  save('muted', S.muted);
}

const TYPING = 'input, textarea, select, [contenteditable="true"]';

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.isComposing || event.keyCode === 229) return;
  if (event.target.closest && event.target.closest(TYPING)) return;
  if (document.querySelector('dialog[open]')) return;

  const onControl = Boolean(event.target.closest && event.target.closest('button, a'));
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  let handled = true;

  if ((key === ' ' && !onControl) || key === 'k' || key === 'л') togglePlay();
  else if (key === 'ArrowRight' && event.shiftKey) next();
  else if (key === 'ArrowLeft' && event.shiftKey) prev();
  else if (key === 'n' || key === 'т') next();
  else if (key === 'p' || key === 'з') prev();
  else if (key === 'ArrowRight') seekBy(10);
  else if (key === 'ArrowLeft') seekBy(-10);
  else if (key === 'ArrowUp') changeVolume(5);
  else if (key === 'ArrowDown') changeVolume(-5);
  else if (key === 'm' || key === 'ь') $('muteBtn').click();
  else if (key === 'l' || key === 'д') toggleFavorite(S.currentId);
  else if (key === 's' || key === 'ы') $('shuffleBtn').click();
  else if (key === 'r' || key === 'к') $('repeatBtn').click();
  else if (key === '/' || key === '.') {
    setTab('youtube');
    $('searchInput').focus();
  } else handled = false;

  if (handled) event.preventDefault();
});

let installPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt = event;
  $('installBtn').hidden = false;
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  $('installBtn').hidden = true;
  toast('WaveTube установлен');
});
$('installBtn').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $('installBtn').hidden = true;
});

desktop.addEventListener('change', () => setTab(S.tab));

// В фоне Safari замедляет таймеры: при возвращении сверяемся с часами.
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkSleep(); });
// Без этого слушателя iOS не применяет стили :active при касании.
document.addEventListener('touchstart', () => {}, { passive: true });

/* ============================================================
   Запуск
   ============================================================ */

/** На iPhone и iPad громкость страницы менять нельзя, только кнопками устройства. */
function isAppleTouch() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1);
}

const EQ_BARS = 26;
$('coverEq').append(...Array.from({ length: EQ_BARS }, (_, i) => {
  const bar = document.createElement('i');
  // Высота собрана из двух волн, чтобы полосы не выглядели случайным шумом.
  const height = 0.5 + 0.26 * Math.sin(i * 0.9) + 0.2 * Math.sin(i * 2.3 + 1);
  bar.style.setProperty('--h', Math.max(0.16, height).toFixed(2));
  bar.style.setProperty('--d', (0.5 + ((i * 7) % 11) * 0.05).toFixed(2) + 's');
  bar.style.setProperty('--w', (-((i * 5) % 13) * 0.11).toFixed(2) + 's');
  return bar;
}));

if (isAppleTouch()) {
  $('volSlider').hidden = true;
  $('volNote').hidden = false;
  S.volume = 100;
}
$('origin').textContent = location.origin;

if (S.shuffle) refillBag();
setMode(S.mode);
setTab('now');
renderModes();
renderVolume();
renderSearchHint();
renderNow();
renderQueue();
connectYouTube();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {
    // Без сервис-воркера плеер работает, только не открывается без сети.
  });
}
