const card = document.getElementById('card');
const label = document.getElementById('label');
const sub = document.getElementById('sub');
const clip = document.getElementById('clip');

window.overlay.onState((state) => {
  card.classList.toggle('is-live', state.listening && state.canClip);
  card.classList.toggle('is-paused', !state.listening);
  card.classList.toggle('is-error', state.listening && !state.canClip);

  label.textContent = state.saving ? 'Saving…' : state.listening ? 'Listening' : 'Paused';
  sub.textContent = state.bufferText || (state.listening ? 'Ready to clip' : 'Listening is off');
  clip.disabled = !state.canClip || state.saving;
  clip.textContent = state.saving ? '…' : 'Clip';
});

document.getElementById('clip').addEventListener('click', () => window.overlay.clip());
document.getElementById('open').addEventListener('click', () => window.overlay.open());
document.getElementById('close').addEventListener('click', () => window.overlay.close());
