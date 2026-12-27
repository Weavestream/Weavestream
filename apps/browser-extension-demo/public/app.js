// SPDX-License-Identifier: AGPL-3.0-or-later
import { DEMO_KEY, entries, isPortal } from './data.js';

const $ = (id) => document.getElementById(id);

$('server').value = location.origin;
$('key').value = DEMO_KEY;

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    const input = $(button.dataset.copy);
    input.select();
    try {
      await navigator.clipboard.writeText(input.value);
      $('copied').textContent = 'Copied.';
    } catch {
      $('copied').textContent = 'Copy did not work. The text is selected, so copy it by hand.';
    }
  });
}

$('login').addEventListener('submit', (event) => {
  event.preventDefault();
  const match = entries.find(
    (e) => isPortal(e) && e.username === $('username').value && e.password === $('password').value,
  );
  const result = $('result');
  result.className = match ? 'ok' : 'bad';
  result.textContent = match
    ? `It worked. The login of ${match.company.name} is correct.`
    : 'This is not a demo login. Let the extension fill the form.';
});
