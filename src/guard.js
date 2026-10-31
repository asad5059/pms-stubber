const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// The simulator writes patients/appointments and can trigger notifications, so it only runs against
// environments the developer marked as non-production, and asks once before using a new remote host.
export function checkTarget(profile, settings, approvedHosts = []) {
  if (!settings.allowedEnvs.includes(profile.env)) {
    return { ok: false, reason: `Environment "${profile.env}" is not allowed (allowed: ${settings.allowedEnvs.join(', ')})` };
  }

  const hosts = [];
  for (const [label, url] of [['baseUrl', profile.baseUrl], ['wsUrl', profile.wsUrl]]) {
    if (!url) continue;
    try {
      hosts.push(new URL(url).hostname);
    } catch {
      return { ok: false, reason: `${label} is not a valid URL` };
    }
  }

  for (const host of hosts) {
    for (const pattern of settings.denyHostPatterns) {
      if (new RegExp(pattern, 'i').test(host)) {
        return { ok: false, reason: `Host ${host} matches deny pattern ${pattern}` };
      }
    }
  }

  const unapproved = [...new Set(hosts)].filter((h) => !LOCAL_HOSTS.has(h) && !approvedHosts.includes(h));
  if (unapproved.length) {
    return { ok: false, needsApproval: true, hosts: unapproved, reason: `Approve host(s) before first use: ${unapproved.join(', ')}` };
  }
  return { ok: true };
}
