// One-time links: #setup=<token> creates the first admin; #reset=<token> sets a new password.
// The token stays in the fragment, so it is never sent to the server except in the POST body.
(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.hash.slice(1));
  const setupToken = params.get('setup');
  const resetToken = params.get('reset');
  const token = setupToken || resetToken;

  // The icon comes from the phone app's files; a server built without them has none.
  const icon = $('icon');
  if (icon.complete && !icon.naturalWidth) icon.remove();
  else icon.addEventListener('error', () => icon.remove());

  if (!token) {
    $('intro').textContent = 'This page needs a setup link or a reset link. Ask your server admin for one.';
    return;
  }
  // Drop the token from the address bar and history.
  history.replaceState(null, '', location.pathname);

  if (setupToken) {
    $('title').textContent = 'Create the admin account';
    $('intro').textContent =
      "Choose a username and password for this server's admin. You'll use them to sign in from the Stickeez Mac app.";
    $('submit').textContent = 'Create admin account';
  } else {
    $('title').textContent = 'Choose a new password';
    $('intro').textContent = "Choose a new password for your Stickeez account. Your notes stay encrypted, and your recovery key doesn't change.";
    $('username-row').remove();
    $('submit').textContent = 'Save password';
  }
  $('form').hidden = false;

  $('form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const message = $('message');
    message.textContent = '';
    if ($('password').value !== $('confirm').value) {
      message.textContent = "The passwords don't match.";
      return;
    }
    $('submit').disabled = true;
    const body = { token, password: $('password').value };
    if (setupToken) body.username = $('username').value;
    try {
      const res = await fetch(setupToken ? '/v1/setup' : '/v1/auth/set-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        $('form').remove();
        $('intro').textContent = setupToken
          ? 'Your admin account is ready. Next, install the Stickeez Mac app and sign in with it.'
          : 'Your password is changed. Sign in with it from the Stickeez app.';
        return;
      }
      const data = await res.json().catch(() => ({}));
      message.textContent = data?.error?.message || `Something went wrong (HTTP ${res.status}). Try again.`;
    } catch {
      message.textContent = "Couldn't reach the server. Check your connection and try again.";
    }
    $('submit').disabled = false;
  });
})();
