// Kill switch (freefall safety/killswitch.py): Escape twice within 1 s in a focused Pilot window stops the agent and the mic.
const pilot = window.pilot;
const ESC_MS = 1000;
let lastEsc = -Infinity;

// Capture phase: the second Escape stops before the view's own Escape (which closes the panel) runs.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.repeat) return;
  const now = performance.now();
  if (now - lastEsc <= ESC_MS) { lastEsc = -Infinity; pilot.send({ cmd: 'stop' }); }
  else lastEsc = now;
}, true);
