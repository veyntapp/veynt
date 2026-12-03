# Veynt — Privacy Policy

_Last updated: December 3, 2026. The full, current policy is at https://veynt.app/privacy/_

**Your account.** Veynt needs a free account: an email address and a password. Our server (Cloudflare, at api.veynt.app) stores your email, your password only as a salted PBKDF2-SHA256 hash, the public wallet addresses and labels you add, your shared settings (alert levels, check frequency, chains, Spark and Morpho choices), whether your email is confirmed, and sign-in sessions (stored only as hashes). This keeps your wallets the same in the extension, on veynt.app and in optional email alerts. Account emails (confirmation, password reset) are sent through Resend. You can delete your account and all of this at any time from the dashboard at veynt.app.

**What stays in your browser.** Custom RPC links (they can contain private API keys), the Own RPC only choice, notification choices, the latest check results and a short alert history. Logging out or removing the extension deletes them.

**What the extension sends.** To check positions, it sends read-only requests containing your wallet addresses to public blockchain RPC providers (by default PublicNode, with dRPC, MEV Blocker, 1RPC or the network's own public RPC as backups; or the RPC you set in Settings). To check stablecoin and token prices, it asks DefiLlama using token contract addresses only. To sign in and keep your wallet list and settings in sync, it talks to api.veynt.app. These providers may log requests under their own privacy policies and can see your IP address. To keep addresses away from public RPC providers, turn on **Own RPC only** in Settings.

**Morpho (optional, off by default).** If you turn on Morpho, Veynt asks Morpho's public API (api.morpho.org) which Morpho markets your addresses use, at most every 3 hours and when you press refresh. Morpho is always off while Own RPC only is on.

**What it never does.** No analytics, no tracking, no ads, no selling or sharing of personal information. It never asks for or handles private keys, seed phrases, signatures or wallet connections, and it cannot move funds.

**Contact.** Questions or data requests: veyntapp@gmail.com · https://veynt.app
