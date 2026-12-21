// One-time links: #setup=<token> creates the first admin; #reset=<token> sets a new password.
// The token stays in the fragment, so it is never sent to the server except in the POST body.
(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.hash.slice(1));
  const setupToken = params.get('setup');
  const resetToken = params.get('reset');
  const token = setupToken || resetToken;

  if (!token) {
    $('intro').textContent = 'This page needs a setup or reset link. Ask your server admin for one.';
    return;
  }
  // Drop the token from the address bar and history.
  history.replaceState(null, '', location.pathname);

  if (setupToken) {
    $('title').textContent = 'Create the admin account';
    $('intro').textContent =
      'Choose the username and password for this server’s administrator. To sync notes, you then sign in with them from the Stickeez Mac app.';
  } else {
    $('title').textContent = 'Choose a new password';
    $('intro').textContent = 'Pick a new password for your Stickeez account. Your notes stay encrypted; this doesn’t change your recovery key.';
    $('username-row').remove();
  }
  $('form').hidden = false;

  $('form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const message = $('message');
    message.textContent = '';
    if ($('password').value !== $('confirm').value) {
      message.textContent = 'The passwords don’t match.';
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
          ? 'Done. Your admin account exists. Next, install the Stickeez Mac app and sign in with it.'
          : 'Done. Sign in with your new password.';
        return;
      }
      const data = await res.json().catch(() => ({}));
      message.textContent = data?.error?.message || `Something went wrong (${res.status}).`;
    } catch {
      message.textContent = 'Could not reach the server.';
    }
    $('submit').disabled = false;
  });
})();
