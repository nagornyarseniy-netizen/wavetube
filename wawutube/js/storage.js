// Обёртка над localStorage. В приватном режиме или при переполнении
// хранилища любое обращение может бросить исключение, поэтому всё в try/catch.
const PREFIX = 'wavetube:';

export function load(key, fallback) {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function save(key, value) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function remove(key) {
  try {
    localStorage.removeItem(PREFIX + key);
  } catch {
    // хранилище недоступно, удалять нечего
  }
}
