# dsh-arckep

English | [Русский](README.ru.md)

Connect [Arckép](https://arckep.ru/dsh) to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). Choose a chat model, see its ruble rates and follow the wallet balance and spending. Models can use their own search by default. Media tools are optional.

> **Unofficial.** This community plugin is not made by, endorsed by or affiliated with
> DeepSeek. You need your own Arckép account.

**Access applies to your whole DSH profile.** Agents can spend the available balance on chats and permitted tools without further confirmation. Automatic context compaction may also cost money. Only connect profiles you trust.

## Install or upgrade

To test the 1.1.1 release candidate, enter the absolute path to `dsh-arckep-1.1.1.tgz` in Add plugin. Until release, npm may still supply the older balance widget. Target versions are DSH 0.4.0-rc.2 and Node.js 24.22.3 or later in the 24 series, or Node.js 26.13.1 and newer. Run these commands after release in the same profile where you use DSH.

```sh
dsh plugin --profile web add dsh-arckep
dsh --profile web
```

You can also choose **Add plugin** in the DSH Web app and enter `dsh-arckep`. If the registry is unreachable, the [connection page](https://arckep.ru/dsh) will provide the archive link after release. Paste that link into **Add plugin**. For a later upgrade, repeat the installation with the new archive URL. To install a repository version, use `dsh plugin --profile web add github:gmen1057/dsh-arckep#<commit-or-tag>`.

Desktop uses a separate profile. Launch it once, fully quit, install with the app's CLI using `dsh plugin --profile desktop add dsh-arckep` and reopen the app. The release candidate has been tested with simulated services and DOM tests. Full application sessions, Desktop and live purchases still require acceptance testing.

## Connect

1. Enter your DSH Web session using the local launcher link. A DeepSeek model key is optional for this plugin. If DSH offers DeepSeek sign-in, skip it or return to Plugins.
2. Choose **Plugins → dsh-arckep → Connect Arckép**. Alternatively click the balance badge or open **Settings → Arckép**. Follow the link shown with the code. For a remote Host, visit [arckep.ru/dsh](https://arckep.ru/dsh) on another device and type the same code.
3. Check the code, payer and device in Arckép. Media is off by default. Enable it only if your agent needs it. Approve the connection once. The code lasts up to ten minutes.
4. Choose **Arckép** in the chat model picker. **Settings → Arckép** shows current prices and sets the default for new chats. The plugin may choose DeepSeek Flash automatically if the profile is empty and the model is available. It preserves existing choices where another provider is configured or the state is unclear.

The catalog comes from Arckép, including available Claude models. Image input and reasoning levels vary by model. Leaving reasoning unset uses the service default. The displayed input and output rates are per million tokens. Cache, time of day and long context may change the rate. A conversation can take several requests.

## Balance and tools

Click the amount in the header or sidebar for the wallet balance, device spending and pending reservations. The 30-day spending summary can differ from lifetime spending.

**Search.** The general DSH hint about DeepSeek Search API on **Automatic** does not apply to Arckép chats. Models can decide when to use their own search at their own rates. If a model has no built-in search, Automatic leaves search off. Check the model in **Settings → Arckép** to see which applies.

To use DSH search instead, choose a service under **Plugins → Web search and fetch → Web search provider**. The plugin respects existing selections. Choose **Automatic** to return to model search. Set page retrieval separately under **Web fetch provider**. Selecting Arckép costs ₽0.10 per search with results or page returned, on top of chat charges. These Arckép services work only in Arckép chats.

**Media.** The [device page](https://arckep.ru/dsh) lets you grant access to other Arckép models via MCP for images, video, 3D, audio, speech and transcription. Refresh the card after changing permissions. You can pause media for the profile under **Settings → Arckép**. Ask for media in a standard agent session on an Arckép model. DSH loads tool schemas on demand. Restricted presets can hide tools.

**Upgrading from 0.x** keeps the original `ARCKEP_API_KEY` for the balance view only. A manual key needs `balance:read`. It is never promoted to paid access. While connected, the device credential supplies balance and usage. Disconnecting reveals the old widget again.

## Connection issues

- If a code expires, start again. If the browser blocked the new tab, open the link beside the code. On a shared Host, all signed-in DSH browsers may see the code.
- If model selection is unavailable, refresh the card. Check for a custom provider named `arckep` or a server named `arckep_media`. The plugin leaves occupied names alone.
- For a lost chat response, check the request ID on the card before sending again. The card keeps the ten most recent interrupted IDs in memory until the profile disconnects or DSH stops. Save the ID to check it later in Settings. Recovery reads the returned text if still available. It does not replay tools or insert a message into your chat. A new request can cost money.
- Choose **Disconnect** in the plugin or settings to revoke this connection only. If offline, use the matching **#ID** on [arckep.ru/dsh](https://arckep.ru/dsh) to finish revocation. Disconnect before removing with `dsh plugin --profile web remove dsh-arckep`.

## Privacy and development

The Host stores the device key under `ARCKEP_DSH_DEVICE_KEY`. Leave this name out of environment files. The browser receives the short code and public link. The polling secret and device key stay on the Host. Processes running as your OS user may access DSH's credential store. See [SECURITY.md](SECURITY.md).

The Host uses HTTPS to arckep.ru. After a successful read through media.arckep.ru during an outage, new chats use that endpoint. Each started step keeps its original destination. Plugin-managed HTTP requests reject redirects. Chat and MCP use DSH's own transports. The Arckép route disables automatic model retries, uses a 27-minute chat timeout and a six-minute MCP call timeout. Retrying one tool order requires reusing its original `idempotency_key`. Changing the key can create another order.

For local development run `npm ci`, `npm run check`, `npm test` and `npm pack --dry-run`. There is no install script or build step. The optional `DSH_ARCKEP_TEST_ORIGIN` is for a loopback balance mock only. Device features are disabled in this mode. Use disposable fake credentials.

The original widget drew on [dsh-web-billing](https://github.com/bpc-oss/dsh-web-billing). [MIT](LICENSE) © 2026 gmen1057
