export function readPorts(env) {
  return {
    api: readPort(env, 'DROPVAULT_API_PORT', 3000),
    provider: readPort(env, 'DROPVAULT_PROVIDER_PORT', 3001),
  };
}

export async function checkReadiness(env, fetchImpl = fetch) {
  const { api, provider } = readPorts(env);
  const services = [
    { name: 'API', url: `http://127.0.0.1:${api}/api/health`, valid: body => body?.data?.status === 'ok' },
    { name: 'Mock provider', url: `http://127.0.0.1:${provider}/health`, valid: body => body?.status === 'ok' && body?.service === 'mock-payment' },
  ];
  return Promise.all(services.map(async ({ name, url, valid }) => {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(3_000), redirect: 'error' });
      if (!response.ok) return { name, url, ok: false, reason: `HTTP ${response.status}` };
      const body = await response.json();
      return valid(body) ? { name, url, ok: true } : { name, url, ok: false, reason: 'invalid health response' };
    } catch (error) {
      return { name, url, ok: false, reason: error instanceof Error ? error.message : 'unreachable' };
    }
  }));
}

function readPort(env, name, fallback) {
  const value = Number(env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name} must be an integer between 1 and 65535.`);
  return value;
}
