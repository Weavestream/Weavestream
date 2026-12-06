import {
  configureEgressGuard,
  EgressBlockedError,
  resetEgressGuardForTests,
  resolveEgressAddress,
  safeFetch,
  setDefaultResolveForTests,
  type EgressBlockedInfo,
} from './safe-fetch.js';
import {
  __testing,
  ADMIN_PRIVATE_ENDPOINT_CIDRS,
  ipMatchesAny,
  parseCidr,
  parseCidrList,
} from './private-cidrs.js';

describe('safeFetch — egress guard', () => {
  const okFetch = (() =>
    new Response('hello', { status: 200 })) as unknown as typeof fetch;
  const resolveTo = (ips: readonly string[]) => async () => ips;

  afterEach(() => resetEgressGuardForTests());

  describe('protocol + URL validation', () => {
    it('rejects non-http(s) URLs', async () => {
      await expect(
        safeFetch('file:///etc/passwd', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
          resolve: resolveTo(['203.0.113.5']),
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });

    it('rejects malformed URLs', async () => {
      await expect(
        safeFetch('not a url', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
          resolve: resolveTo(['203.0.113.5']),
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });
  });

  describe('private network blocking (defaults)', () => {
    const cases: Array<[string, string]> = [
      ['loopback IPv4', '127.0.0.1'],
      ['loopback IPv6', '::1'],
      ['RFC1918 10.x', '10.0.5.7'],
      ['RFC1918 172.16/12', '172.20.0.1'],
      ['RFC1918 192.168/16', '192.168.5.10'],
      ['link-local 169.254', '169.254.1.1'],
      ['AWS metadata', '169.254.169.254'],
      ['CGNAT 100.64/10', '100.96.0.1'],
      ['IPv6 unique-local', 'fc00::1'],
      ['IPv6 link-local', 'fe80::1'],
      ['multicast IPv4', '224.0.0.1'],
      ['multicast IPv6', 'ff00::1'],
    ];
    for (const [label, ip] of cases) {
      it(`blocks ${label} (${ip})`, async () => {
        await expect(
          safeFetch('https://attacker.example/probe', {
            timeoutMs: 1000,
            fetchImpl: okFetch,
            resolve: resolveTo([ip]),
          }),
        ).rejects.toBeInstanceOf(EgressBlockedError);
      });
    }

    it('blocks even when only ONE of multiple A records is private', async () => {
      // The classic DNS-rebinding shape: one public IP + one private IP.
      // We block conservatively so a misbehaving resolver can't slip a
      // private address through.
      await expect(
        safeFetch('https://attacker.example/probe', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
          resolve: resolveTo(['203.0.113.5', '127.0.0.1']),
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });

    it('allows public IPs through', async () => {
      const res = await safeFetch('https://api.example.com/v1', {
        timeoutMs: 1000,
        fetchImpl: okFetch,
        resolve: resolveTo(['8.8.8.8']),
      });
      expect(res.status).toBe(200);
    });
  });

  describe('IP literals', () => {
    it('blocks IP-literal hostnames against the same blocklist', async () => {
      await expect(
        safeFetch('http://127.0.0.1:5432/probe', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });

    it('blocks IPv6 metadata literal', async () => {
      await expect(
        safeFetch('http://[::1]/health', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });
  });

  describe('operator overrides', () => {
    it('EGRESS_ALLOW_PRIVATE_NETWORKS=true bypasses the blocklist', async () => {
      configureEgressGuard({
        allowPrivateNetworks: true,
        allowedPrivateCidrs: '',
      });
      const res = await safeFetch('http://10.0.0.1/api', {
        timeoutMs: 1000,
        fetchImpl: okFetch,
      });
      expect(res.status).toBe(200);
    });

    it('EGRESS_ALLOWED_PRIVATE_CIDRS punches a surgical hole', async () => {
      configureEgressGuard({
        allowPrivateNetworks: false,
        allowedPrivateCidrs: '10.42.0.0/16',
      });
      const res = await safeFetch('https://rmm.lan/api', {
        timeoutMs: 1000,
        fetchImpl: okFetch,
        resolve: resolveTo(['10.42.5.7']),
      });
      expect(res.status).toBe(200);
    });

    it('CIDRs outside the allow-list are still blocked', async () => {
      configureEgressGuard({
        allowPrivateNetworks: false,
        allowedPrivateCidrs: '10.42.0.0/16',
      });
      await expect(
        safeFetch('https://rmm.lan/api', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
          resolve: resolveTo(['10.99.0.5']),
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });

    it('per-call allowPrivateNetworks: true bypasses the blocklist', async () => {
      const res = await safeFetch('http://127.0.0.1:9000/test', {
        timeoutMs: 1000,
        fetchImpl: okFetch,
        allowPrivateNetworks: true,
      });
      expect(res.status).toBe(200);
    });
  });

  describe('per-call extraAllowedPrivateCidrs (AI private-endpoint opt-in)', () => {
    it('allows a private IP covered by the extra allowlist', async () => {
      const res = await safeFetch('http://ollama.lan:11434/v1/models', {
        timeoutMs: 1000,
        fetchImpl: okFetch,
        resolve: resolveTo(['192.168.1.50']),
        extraAllowedPrivateCidrs: ADMIN_PRIVATE_ENDPOINT_CIDRS,
      });
      expect(res.status).toBe(200);
    });

    it('still blocks cloud metadata even with the curated AI list', async () => {
      // The whole point of the curated list vs. allowPrivateNetworks: the
      // opt-in must never open 169.254.169.254 (or any link-local range).
      await expect(
        safeFetch('http://169.254.169.254/latest/meta-data', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
          extraAllowedPrivateCidrs: ADMIN_PRIVATE_ENDPOINT_CIDRS,
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });

    it('blocks private IPs when the option is absent (opt-in off)', async () => {
      // Acceptance-criterion anchor for WS-017: without the explicit
      // setting, an AI-style call to a LAN address must be refused.
      await expect(
        safeFetch('http://ollama.lan:11434/v1/models', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
          resolve: resolveTo(['192.168.1.50']),
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });

    it('validates EVERY resolved address, not just the first (mixed DNS)', async () => {
      // Rebinding-flavoured shape: one record inside the curated list,
      // one on a link-local range the list deliberately excludes. The
      // request must be blocked because the excluded address could be
      // the one the connection actually reaches.
      await expect(
        safeFetch('http://ollama.lan:11434/v1/models', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
          resolve: resolveTo(['192.168.1.10', '169.254.169.254']),
          extraAllowedPrivateCidrs: ADMIN_PRIVATE_ENDPOINT_CIDRS,
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });

    it('blocks a redirect hop to a range the extra list does not cover', async () => {
      // First hop: allowed LAN address. Redirect target resolves to a
      // link-local address outside the curated list → must be blocked on
      // re-validation.
      let call = 0;
      const fetchImpl = (() =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: 'http://metadata.lan/creds' },
          }),
        )) as unknown as typeof fetch;
      const resolve = async () => {
        call += 1;
        return call === 1 ? ['192.168.1.50'] : ['169.254.169.254'];
      };
      await expect(
        safeFetch('http://ollama.lan:11434/v1/models', {
          timeoutMs: 1000,
          fetchImpl,
          resolve,
          extraAllowedPrivateCidrs: ADMIN_PRIVATE_ENDPOINT_CIDRS,
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });
  });

  describe('telemetry', () => {
    it('invokes onBlocked with redacted URL + reason on every block', async () => {
      const blocks: EgressBlockedInfo[] = [];
      configureEgressGuard({
        allowPrivateNetworks: false,
        allowedPrivateCidrs: '',
        onBlocked: (info) => blocks.push(info),
      });
      await expect(
        safeFetch('http://user:pass@127.0.0.1/probe', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
      expect(blocks).toHaveLength(1);
      const block = blocks[0]!;
      expect(block.reason).toBe('private_ip_blocked');
      expect(block.matchedCidr).toBe('127.0.0.0/8');
      expect(block.url).not.toContain('user:pass');
    });

    it('strips userinfo and the query string from the blocked URL', async () => {
      // The blocked URL lands in the durable, append-only audit log, so it
      // must never carry credentials — neither `user:pass@` userinfo nor
      // query-string secrets (API keys, signed-URL tokens, webhook creds).
      const blocks: EgressBlockedInfo[] = [];
      configureEgressGuard({
        allowPrivateNetworks: false,
        allowedPrivateCidrs: '',
        onBlocked: (info) => blocks.push(info),
      });
      await expect(
        safeFetch('http://user:pass@127.0.0.1/probe?token=secret&key=abc', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
      expect(blocks).toHaveLength(1);
      expect(blocks[0]!.url).toBe('http://127.0.0.1/probe');
    });

    it('telemetry that throws does not break the block', async () => {
      configureEgressGuard({
        allowPrivateNetworks: false,
        allowedPrivateCidrs: '',
        onBlocked: () => {
          throw new Error('audit-log down');
        },
      });
      await expect(
        safeFetch('http://10.0.0.1/probe', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });
  });

  describe('deadline covers DNS resolution', () => {
    const stalledResolve = () => new Promise<readonly string[]>(() => {});

    it('rejects when the lookup outlasts timeoutMs, and never fetches', async () => {
      const fetchImpl = jest.fn(okFetch);
      await expect(
        safeFetch('https://api.example.com/x', {
          timeoutMs: 20,
          fetchImpl: fetchImpl as unknown as typeof fetch,
          resolve: stalledResolve,
        }),
      ).rejects.toThrow(/timeout after 20ms/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('rejects with the caller reason when its signal aborts during the lookup', async () => {
      const ctl = new AbortController();
      const pending = safeFetch('https://api.example.com/x', {
        timeoutMs: 10_000,
        fetchImpl: okFetch,
        resolve: stalledResolve,
        signal: ctl.signal,
      });
      ctl.abort(new Error('caller gave up'));
      await expect(pending).rejects.toThrow('caller gave up');
    });

    it('rejects at once for a signal that is already aborted', async () => {
      const resolve = jest.fn(resolveTo(['8.8.8.8']));
      await expect(
        safeFetch('https://api.example.com/x', {
          timeoutMs: 10_000,
          fetchImpl: okFetch,
          resolve,
          signal: AbortSignal.abort(new Error('already aborted')),
        }),
      ).rejects.toThrow('already aborted');
    });
  });

  describe('response size cap', () => {
    it('aborts the body stream when maxResponseBytes is exceeded', async () => {
      const oversized = (() =>
        new Response('a'.repeat(10_000), { status: 200 })) as unknown as typeof fetch;
      const res = await safeFetch('https://api.example.com/big', {
        timeoutMs: 1000,
        fetchImpl: oversized,
        resolve: resolveTo(['8.8.8.8']),
        maxResponseBytes: 100,
      });
      await expect(res.text()).rejects.toThrow(/exceeded/);
    });

    it('lets compliant bodies through unchanged', async () => {
      const small = (() =>
        new Response('compact', { status: 200 })) as unknown as typeof fetch;
      const res = await safeFetch('https://api.example.com/small', {
        timeoutMs: 1000,
        fetchImpl: small,
        resolve: resolveTo(['8.8.8.8']),
        maxResponseBytes: 1_000,
      });
      await expect(res.text()).resolves.toBe('compact');
    });
  });

  describe('redirect re-validation', () => {
    // Builds a `fetch` stub that returns the queued responses in order.
    const queueFetch = (responses: Response[]) => {
      let i = 0;
      return ((_url: string, _init?: RequestInit) => {
        const next = responses[i++];
        if (!next) throw new Error('queueFetch exhausted');
        return Promise.resolve(next);
      }) as unknown as typeof fetch;
    };

    it('follows a redirect when both hops resolve to public IPs', async () => {
      const fetchImpl = queueFetch([
        new Response(null, {
          status: 302,
          headers: { location: 'https://final.example/done' },
        }),
        new Response('ok', { status: 200 }),
      ]);
      const res = await safeFetch('https://start.example/go', {
        timeoutMs: 1000,
        fetchImpl,
        // Both hostnames resolve to the same public IP for the test.
        resolve: resolveTo(['8.8.8.8']),
      });
      expect(res.status).toBe(200);
      await expect(res.text()).resolves.toBe('ok');
    });

    it('blocks a redirect that points at a private IP', async () => {
      // First hop returns a 302 → https://internal.example/. The resolve
      // stub returns a public IP for the first lookup and a private IP
      // for the destination, so the second safeFetch entry must reject
      // with EgressBlockedError instead of performing the request.
      let call = 0;
      const fetchImpl = (() =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: 'https://internal.example/admin' },
          }),
        )) as unknown as typeof fetch;
      const resolve = async () => {
        call += 1;
        return call === 1 ? ['8.8.8.8'] : ['10.0.0.1'];
      };
      await expect(
        safeFetch('https://public.example/login', {
          timeoutMs: 1000,
          fetchImpl,
          resolve,
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });

    it('caps the redirect chain at MAX_REDIRECT_HOPS', async () => {
      // Endless redirect to a new public URL each hop. The guard must
      // abort the chain rather than spin forever.
      let hop = 0;
      const fetchImpl = (() => {
        hop += 1;
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: `https://hop${hop}.example/next` },
          }),
        );
      }) as unknown as typeof fetch;
      await expect(
        safeFetch('https://hop0.example/start', {
          timeoutMs: 1000,
          fetchImpl,
          resolve: resolveTo(['8.8.8.8']),
        }),
      ).rejects.toThrow(/redirect hops/);
    });

    it('returns the 3xx response when caller opts out via redirect: manual', async () => {
      const fetchImpl = queueFetch([
        new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.example/' },
        }),
      ]);
      const res = await safeFetch('https://start.example/go', {
        timeoutMs: 1000,
        fetchImpl,
        resolve: resolveTo(['8.8.8.8']),
        redirect: 'manual',
      });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('https://elsewhere.example/');
    });
  });

  describe('redirect header, body and method rules', () => {
    type Sent = { url: string; method: string; headers: Headers; body: unknown };

    // Replies with a single redirect, then 200, and records every request.
    const redirectOnce = (status: number, location: string) => {
      const sent: Sent[] = [];
      const fetchImpl = ((url: string, init?: RequestInit) => {
        sent.push({
          url,
          method: init?.method ?? 'GET',
          headers: new Headers(init?.headers),
          body: init?.body,
        });
        return Promise.resolve(
          sent.length === 1
            ? new Response(null, { status, headers: { location } })
            : new Response('ok', { status: 200 }),
        );
      }) as unknown as typeof fetch;
      return { sent, fetchImpl };
    };
    const base = { timeoutMs: 1000, resolve: resolveTo(['8.8.8.8']) };

    it('strips Authorization, Proxy-Authorization and Cookie on a cross-origin hop', async () => {
      const { sent, fetchImpl } = redirectOnce(302, 'https://other.example/x');
      const res = await safeFetch('https://start.example/go', {
        ...base,
        fetchImpl,
        headers: {
          AUTHORIZATION: 'Bearer secret',
          'proxy-Authorization': 'Basic secret',
          Cookie: 'sid=secret',
          Accept: 'application/json',
          'User-Agent': 'weavestream-test',
        },
      });
      expect(res.status).toBe(200);
      expect(sent).toHaveLength(2);
      expect(sent[0]!.headers.get('authorization')).toBe('Bearer secret');
      const hop = sent[1]!.headers;
      expect(hop.get('authorization')).toBeNull();
      expect(hop.get('proxy-authorization')).toBeNull();
      expect(hop.get('cookie')).toBeNull();
      expect(hop.get('accept')).toBe('application/json');
      expect(hop.get('user-agent')).toBe('weavestream-test');
    });

    it('keeps credentials on a same-origin hop', async () => {
      const { sent, fetchImpl } = redirectOnce(302, '/moved');
      await safeFetch('https://start.example/go', {
        ...base,
        fetchImpl,
        headers: { Authorization: 'Bearer secret', 'X-API-Key': 'k' },
      });
      expect(sent[1]!.url).toBe('https://start.example/moved');
      expect(sent[1]!.headers.get('authorization')).toBe('Bearer secret');
      expect(sent[1]!.headers.get('x-api-key')).toBe('k');
    });

    it('treats a port change as cross-origin', async () => {
      const { sent, fetchImpl } = redirectOnce(302, 'https://start.example:8443/go');
      await safeFetch('https://start.example/go', {
        ...base,
        fetchImpl,
        headers: { Authorization: 'Bearer secret' },
      });
      expect(sent[1]!.headers.get('authorization')).toBeNull();
    });

    it('refuses a cross-origin hop that carries a non-allowlisted header', async () => {
      const { sent, fetchImpl } = redirectOnce(302, 'https://other.example/x');
      await expect(
        safeFetch('https://start.example/go', {
          ...base,
          fetchImpl,
          headers: { Accept: 'application/json', 'X-API-KEY': 'secret-key' },
        }),
      ).rejects.toThrow(/non-allowlisted headers: x-api-key/);
      expect(sent).toHaveLength(1);
    });

    it('never puts a header value in the refusal message', async () => {
      const { fetchImpl } = redirectOnce(302, 'https://other.example/x');
      const err = await safeFetch('https://start.example/go', {
        ...base,
        fetchImpl,
        headers: { 'X-API-Key': 'secret-key' },
      }).catch((e: unknown) => e);
      expect(String(err)).not.toContain('secret-key');
    });

    it('refuses a cross-origin 307 that would re-send the body', async () => {
      const { sent, fetchImpl } = redirectOnce(307, 'https://other.example/x');
      await expect(
        safeFetch('https://start.example/go', {
          ...base,
          fetchImpl,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"prompt":"customer data"}',
        }),
      ).rejects.toThrow(/request body across origins/);
      expect(sent).toHaveLength(1);
    });

    it.each([303, 301, 302])('rewrites POST to a bodyless GET on %i', async (status) => {
      const { sent, fetchImpl } = redirectOnce(status, '/result');
      await safeFetch('https://start.example/go', {
        ...base,
        fetchImpl,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer s' },
        body: '{"a":1}',
      });
      expect(sent[1]!.method).toBe('GET');
      expect(sent[1]!.body).toBeUndefined();
      expect(sent[1]!.headers.get('content-type')).toBeNull();
      // Same origin: credentials survive the rewrite.
      expect(sent[1]!.headers.get('authorization')).toBe('Bearer s');
    });

    it('rewrites PUT to GET on 303 but keeps PUT on 301/302', async () => {
      const see = redirectOnce(303, '/r');
      await safeFetch('https://start.example/go', {
        ...base,
        fetchImpl: see.fetchImpl,
        method: 'PUT',
        body: 'x',
      });
      expect(see.sent[1]!.method).toBe('GET');
      expect(see.sent[1]!.body).toBeUndefined();

      const moved = redirectOnce(301, '/r');
      await safeFetch('https://start.example/go', {
        ...base,
        fetchImpl: moved.fetchImpl,
        method: 'PUT',
        body: 'x',
      });
      expect(moved.sent[1]!.method).toBe('PUT');
      expect(moved.sent[1]!.body).toBe('x');
    });

    it('keeps HEAD on 303', async () => {
      const { sent, fetchImpl } = redirectOnce(303, '/r');
      await safeFetch('https://start.example/go', { ...base, fetchImpl, method: 'HEAD' });
      expect(sent[1]!.method).toBe('HEAD');
    });

    it.each([307, 308])('keeps method and body on a same-origin %i', async (status) => {
      const { sent, fetchImpl } = redirectOnce(status, '/r');
      await safeFetch('https://start.example/go', {
        ...base,
        fetchImpl,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"a":1}',
      });
      expect(sent[1]!.method).toBe('POST');
      expect(sent[1]!.body).toBe('{"a":1}');
      expect(sent[1]!.headers.get('content-type')).toBe('application/json');
    });

    it('follows a cross-origin 303 from a POST once the body is dropped', async () => {
      const { sent, fetchImpl } = redirectOnce(303, 'https://other.example/r');
      const res = await safeFetch('https://start.example/go', {
        ...base,
        fetchImpl,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer s' },
        body: '{"a":1}',
      });
      expect(res.status).toBe(200);
      expect(sent[1]!.method).toBe('GET');
      expect(sent[1]!.headers.get('authorization')).toBeNull();
    });

    it('refuses an https → http downgrade, even same-host', async () => {
      const { sent, fetchImpl } = redirectOnce(301, 'http://start.example/go');
      await expect(
        safeFetch('https://start.example/go', { ...base, fetchImpl }),
      ).rejects.toThrow(/https → http redirect downgrade/);
      expect(sent).toHaveLength(1);
    });

    it('still allows an http → https upgrade', async () => {
      const { sent, fetchImpl } = redirectOnce(301, 'https://start.example/go');
      const res = await safeFetch('http://start.example/go', {
        ...base,
        fetchImpl,
        headers: { Accept: 'text/html' },
      });
      expect(res.status).toBe(200);
      expect(sent[1]!.url).toBe('https://start.example/go');
    });
  });

  describe('DNS resolution failures', () => {
    it('surfaces a clean error when the resolver throws', async () => {
      await expect(
        safeFetch('https://nonexistent.invalid/probe', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
          resolve: async () => {
            throw new Error('ENOTFOUND');
          },
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });

    it('surfaces a clean error on empty resolver result', async () => {
      await expect(
        safeFetch('https://nonexistent.invalid/probe', {
          timeoutMs: 1000,
          fetchImpl: okFetch,
          resolve: resolveTo([]),
        }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
    });
  });
});

describe('resolveEgressAddress — raw socket guard', () => {
  const resolveTo = (ips: readonly string[]) => async () => ips;
  const target = 'tls://monitored.example:443';

  afterEach(() => resetEgressGuardForTests());

  it('returns a validated public address, preferring IPv4', async () => {
    await expect(
      resolveEgressAddress('monitored.example', target, {
        resolve: resolveTo(['2606:4700::1111', '93.184.216.34']),
      }),
    ).resolves.toBe('93.184.216.34');
  });

  it('returns a public IPv6 address when that is all there is', async () => {
    await expect(
      resolveEgressAddress('monitored.example', target, {
        resolve: resolveTo(['2606:4700::6810:84e5']),
      }),
    ).resolves.toBe('2606:4700::6810:84e5');
  });

  it.each([
    ['loopback', '127.0.0.1'],
    ['RFC1918', '10.0.0.1'],
    ['cloud metadata', '169.254.169.254'],
    ['IPv6 loopback', '::1'],
    ['IPv4-mapped loopback', '::ffff:127.0.0.1'],
  ])('blocks a %s answer', async (_label, ip) => {
    await expect(
      resolveEgressAddress('monitored.example', target, { resolve: resolveTo([ip]) }),
    ).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('blocks a mixed public + private answer', async () => {
    await expect(
      resolveEgressAddress('monitored.example', target, {
        resolve: resolveTo(['93.184.216.34', '127.0.0.1']),
      }),
    ).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('blocks a private IP literal without resolving it', async () => {
    const resolve = jest.fn(resolveTo(['93.184.216.34']));
    await expect(
      resolveEgressAddress('10.1.2.3', target, { resolve }),
    ).rejects.toBeInstanceOf(EgressBlockedError);
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each(['127.1', '10.1', '0x7f.1', '2130706433', '0177.0.0.1'])(
    'resolves shorthand IPv4 %s instead of trusting it as a literal',
    async (shorthand) => {
      // The system resolver canonicalises shorthand to the real address.
      const resolve = jest.fn(resolveTo(['127.0.0.1']));
      await expect(
        resolveEgressAddress(shorthand, target, { resolve }),
      ).rejects.toBeInstanceOf(EgressBlockedError);
      expect(resolve).toHaveBeenCalledWith(shorthand);
    },
  );

  it('blocks shorthand IPv4 through the real system resolver', async () => {
    await expect(resolveEgressAddress('127.1', target)).rejects.toThrow(/127\.0\.0\.1 is in blocked range/);
  });

  it('fails closed when the resolver returns a non-canonical address', async () => {
    await expect(
      resolveEgressAddress('monitored.example', target, { resolve: resolveTo(['127.1']) }),
    ).rejects.toThrow(/not a canonical IP address/);
    // Even with private networks allowed, a non-address is never handed on.
    configureEgressGuard({ allowPrivateNetworks: true, allowedPrivateCidrs: '' });
    await expect(
      resolveEgressAddress('monitored.example', target, { resolve: resolveTo(['127.1']) }),
    ).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('blocks when DNS returns nothing', async () => {
    await expect(
      resolveEgressAddress('monitored.example', target, { resolve: resolveTo([]) }),
    ).rejects.toBeInstanceOf(EgressBlockedError);
  });

  it('uses the process default resolver when none is passed', async () => {
    setDefaultResolveForTests(resolveTo(['127.0.0.1']));
    await expect(resolveEgressAddress('monitored.example', target)).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
  });

  it('honours the operator allow-list and allow-all settings', async () => {
    configureEgressGuard({ allowPrivateNetworks: false, allowedPrivateCidrs: '10.42.0.0/16' });
    await expect(
      resolveEgressAddress('whois.lan', target, { resolve: resolveTo(['10.42.5.7']) }),
    ).resolves.toBe('10.42.5.7');
    await expect(
      resolveEgressAddress('whois.lan', target, { resolve: resolveTo(['10.99.0.5']) }),
    ).rejects.toBeInstanceOf(EgressBlockedError);

    configureEgressGuard({ allowPrivateNetworks: true, allowedPrivateCidrs: '' });
    await expect(
      resolveEgressAddress('whois.lan', target, { resolve: resolveTo(['127.0.0.1']) }),
    ).resolves.toBe('127.0.0.1');
  });

  it('reports blocks through the telemetry hook', async () => {
    const seen: EgressBlockedInfo[] = [];
    configureEgressGuard({
      allowPrivateNetworks: false,
      allowedPrivateCidrs: '',
      onBlocked: (info) => seen.push(info),
    });
    await expect(
      resolveEgressAddress('monitored.example', target, { resolve: resolveTo(['127.0.0.1']) }),
    ).rejects.toBeInstanceOf(EgressBlockedError);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.reason).toBe('private_ip_blocked');
    expect(seen[0]!.hostname).toBe('monitored.example');
  });
});

describe('parseCidr / ipMatchesAny', () => {
  it('parses an IPv4 host route as /32', () => {
    expect(parseCidr('203.0.113.5').prefix).toBe(32);
  });

  it('rejects out-of-range IPv4 prefixes', () => {
    expect(() => parseCidr('10.0.0.0/33')).toThrow();
  });

  it('rejects out-of-range IPv6 prefixes', () => {
    expect(() => parseCidr('::1/200')).toThrow();
  });

  it('matches hosts inside a /16', () => {
    const cidrs = parseCidrList('10.42.0.0/16');
    expect(ipMatchesAny('10.42.5.7', cidrs)).not.toBeNull();
    expect(ipMatchesAny('10.43.5.7', cidrs)).toBeNull();
  });

  it('matches IPv6 unique-local', () => {
    const cidrs = parseCidrList('fc00::/7');
    expect(ipMatchesAny('fd00::1', cidrs)).not.toBeNull();
    expect(ipMatchesAny('2001:db8::1', cidrs)).toBeNull();
  });

  it('still matches a zone-scoped link-local address against fe80::/10', () => {
    // The shared IPv6 parser rejects zone IDs. The egress wrapper drops
    // the zone instead; otherwise a scoped DNS result would match no
    // blocklist entry and slip past the guard.
    const cidrs = parseCidrList('fe80::/10');
    expect(ipMatchesAny('fe80::1%eth0', cidrs)).not.toBeNull();
    expect(ipMatchesAny('fe80::1', cidrs)).not.toBeNull();
  });

  describe('IPv6 arithmetic (shared parser behind the egress wrapper)', () => {
    const { ipv6ToBigInt, ipv6Mask } = __testing;
    it('drops a zone ID before parsing', () => {
      expect(ipv6ToBigInt('fe80::1%eth0')).toBe(ipv6ToBigInt('fe80::1'));
      expect(ipv6ToBigInt('fe80::1')).not.toBeNull();
    });
    it('rejects garbage', () => {
      expect(ipv6ToBigInt('not-an-ip')).toBeNull();
      expect(ipv6ToBigInt('[::1]')).toBeNull();
    });
    it('builds the correct mask', () => {
      expect(ipv6Mask(0)).toBe(0n);
      expect(ipv6Mask(128)).toBe((1n << 128n) - 1n);
    });
  });

  it('parseCidrList tolerates whitespace + trailing commas', () => {
    expect(
      parseCidrList(' 10.0.0.0/8 , 192.168.0.0/16 ,').map((c) => c.raw),
    ).toEqual(['10.0.0.0/8', '192.168.0.0/16']);
  });

  it('parseCidrList returns [] for empty input', () => {
    expect(parseCidrList('')).toEqual([]);
    expect(parseCidrList(null)).toEqual([]);
    expect(parseCidrList(undefined)).toEqual([]);
  });

  describe('IPv4 arithmetic', () => {
    const { ipv4ToInt, ipv4Mask } = __testing;
    it('encodes 0.0.0.0 / 255.255.255.255', () => {
      expect(ipv4ToInt('0.0.0.0')).toBe(0);
      expect(ipv4ToInt('255.255.255.255')).toBe(0xffffffff);
    });
    it('rejects garbage', () => {
      expect(ipv4ToInt('256.0.0.0')).toBeNull();
      expect(ipv4ToInt('foo')).toBeNull();
      expect(ipv4ToInt('1.2.3')).toBeNull();
    });
    it('builds the correct mask', () => {
      expect(ipv4Mask(0)).toBe(0);
      expect(ipv4Mask(8)).toBe(0xff000000);
      expect(ipv4Mask(32)).toBe(0xffffffff);
    });
  });
});

describe('safeFetch — timeoutCoversBody', () => {
  const resolveTo = (ips: readonly string[]) => async () => ips;
  afterEach(() => resetEgressGuardForTests());

  /** Headers at once; then the body follows `chunks`, each after `gapMs`, and stalls when `stall` is set. */
  function slowBody(chunks: string[], gapMs: number, stall: boolean) {
    const timers: NodeJS.Timeout[] = [];
    let cancelled = false;
    const fetchImpl = (async () => {
      let i = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          return new Promise<void>((resolve) => {
            if (i >= chunks.length) {
              if (!stall) controller.close();
              // A stalled source never resolves this pull.
              if (!stall) resolve();
              return;
            }
            timers.push(
              setTimeout(() => {
                controller.enqueue(new TextEncoder().encode(chunks[i++]!));
                resolve();
              }, gapMs),
            );
          });
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    return {
      fetchImpl,
      wasCancelled: () => cancelled,
      cleanup: () => timers.forEach(clearTimeout),
    };
  }

  const opts = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) => ({
    timeoutMs: 50,
    timeoutCoversBody: true,
    fetchImpl,
    resolve: resolveTo(['93.184.216.34']),
    ...extra,
  });

  it('fails a body that stalls after the headers, at the deadline', async () => {
    const src = slowBody(['{"a":'], 1, true);
    try {
      const started = Date.now();
      const res = await safeFetch('https://agent.example/client.json', opts(src.fetchImpl));
      await expect(res.text()).rejects.toThrow(/timeout/);
      expect(Date.now() - started).toBeLessThan(500);
      expect(src.wasCancelled()).toBe(true);
    } finally {
      src.cleanup();
    }
  });

  it('fails a body that trickles past the deadline', async () => {
    const src = slowBody(Array.from({ length: 40 }, () => 'x'), 20, false);
    try {
      const started = Date.now();
      const res = await safeFetch('https://agent.example/client.json', opts(src.fetchImpl));
      await expect(res.text()).rejects.toThrow(/timeout/);
      expect(Date.now() - started).toBeLessThan(500);
    } finally {
      src.cleanup();
    }
  });

  it('reads a body that finishes in time, with no late abort', async () => {
    const src = slowBody(['{"a":', '1}'], 5, false);
    const external = new AbortController();
    try {
      const res = await safeFetch(
        'https://agent.example/client.json',
        opts(src.fetchImpl, { timeoutMs: 200, signal: external.signal }),
      );
      await expect(res.json()).resolves.toEqual({ a: 1 });
      // Past the deadline, and an abort after the body is done: nothing fails.
      await new Promise((r) => setTimeout(r, 250));
      external.abort();
    } finally {
      src.cleanup();
    }
  });

  it('honours the caller signal during the body read', async () => {
    const src = slowBody(['{"a":'], 1, true);
    const external = new AbortController();
    try {
      const res = await safeFetch(
        'https://agent.example/client.json',
        opts(src.fetchImpl, { timeoutMs: 5_000, signal: external.signal }),
      );
      const reading = res.text();
      setTimeout(() => external.abort(new Error('caller gave up')), 20);
      await expect(reading).rejects.toThrow(/caller gave up/);
    } finally {
      src.cleanup();
    }
  });

  it('without the flag, keeps today\'s behaviour: the deadline ends at the headers', async () => {
    const src = slowBody(['{"a":', '1}'], 80, false);
    try {
      const res = await safeFetch('https://agent.example/client.json', {
        timeoutMs: 50,
        fetchImpl: src.fetchImpl,
        resolve: resolveTo(['93.184.216.34']),
      });
      await expect(res.json()).resolves.toEqual({ a: 1 });
    } finally {
      src.cleanup();
    }
  });
});
