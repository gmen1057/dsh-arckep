# Security policy

## Reporting a vulnerability

Please report security problems **privately** through GitHub Security Advisories:

1. open the [Security tab](https://github.com/gmen1057/dsh-arckep/security) of this repository;
2. choose **Report a vulnerability** and describe the problem.

Please do not open a public issue for a vulnerability and do not post API keys
anywhere. If you think a key may have leaked, revoke it in arckep.ru
(Settings → API) first.

For a connected device, revoke the matching connection on [Arckép](https://arckep.ru/dsh).
Do not share the pairing code, request contents, raw network traces or DSH startup links in public issues.
If disconnect ran offline, verify revocation on the website.

## What is in scope

- anything that makes the plugin send a key outside its approved HTTPS destinations,
  show it in the browser, write it to a log or to a file other than DSH's credential
  store;
- anything that lets a web page or another local user reach the plugin's routes
  without DSH's own authentication;
- requests to hosts other than `https://arckep.ru` and its direct fallback `https://media.arckep.ru`, or following of redirects;
- any use of the legacy balance key for model or tool requests, accidental duplicate purchases, or a tool
  bypassing a disabled profile or running under a different provider;
- crashes or hangs of DSH caused by the plugin.

## What is out of scope

- the arckep.ru service itself (report problems with it to its operator);
- DSH itself (report to the [DSH project](https://github.com/deepseek-ai/deepseek-harness));
- the fact that DSH's credential store is readable by the OS user DSH runs as, and
  therefore potentially by the agent's tools. Use a dedicated OS user for untrusted work.

## Access model

The old `ARCKEP_API_KEY` is for the balance widget only. Give it only `balance:read`.
Device login stores a separate `ARCKEP_DSH_DEVICE_KEY`. Keep that name out of the environment.
Local tool pauses use a separate non-secret preference record, `ARCKEP_DSH_PAUSED`.
Only connect trusted DSH profiles. All authenticated browsers of that profile share the account,
including control of the connection and access to retrieved replies. The agent can spend within
the server-enforced permissions and total limit without a separate Arckép prompt per call.
Use the website for revocation and lasting permission changes. Local pauses govern this plugin only.

## Supported versions

Only the latest release receives fixes.
