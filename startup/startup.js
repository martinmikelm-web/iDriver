const title = document.getElementById('title');
const status = document.getElementById('status');
const retry = document.getElementById('retry');
const direct = document.getElementById('open-app');
const indicator = document.getElementById('indicator');
const healthUrl = new URL('/health', direct.href);

async function waitForIDriver() {
  title.textContent = 'Spouštím iDriver…';
  status.textContent = 'Připojuji se k serveru. Aplikace se otevře automaticky.';
  indicator.hidden = false;
  retry.hidden = direct.hidden = true;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(healthUrl, {
        credentials: 'omit', cache: 'no-store', signal: controller.signal,
      });
      if (response.ok && response.headers.get('content-type')?.includes('application/json') &&
          (await response.json()).status === 'ok') {
        window.location.replace(direct.href);
        return;
      }
    } catch {
      // The service may still be waking up.
    } finally {
      clearTimeout(timeout);
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
  title.textContent = 'iDriver zatím neodpovídá';
  status.textContent = 'Spuštění trvá déle než obvykle. Zkus se připojit znovu.';
  indicator.hidden = true;
  retry.hidden = direct.hidden = false;
}
retry.addEventListener('click', waitForIDriver);
waitForIDriver();
