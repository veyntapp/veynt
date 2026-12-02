# Veynt — Privacy Policy

_Last updated: December 2, 2026_

Veynt is built to collect nothing about you.

**What it stores, and where.** The wallet addresses and labels you add, your settings, and the latest check results are saved in your browser's local extension storage. They never leave your computer except as described below. Removing the extension deletes them.

**What it sends.** To check positions, the extension sends read-only requests containing the wallet addresses you added to public blockchain RPC providers (by default PublicNode, with dRPC, MEV Blocker, 1RPC or the network's own public RPC as backups; or the RPC you set in Settings). To check stablecoin and token prices, it requests prices from DefiLlama using token contract addresses only (no wallet address or personal data). These providers may log requests under their own privacy policies, and can see your IP address. To keep addresses away from public providers, turn on **Own RPC only** in Settings: Veynt then contacts only the RPCs you set, and if one goes down it stops checking that chain instead of switching to a public provider.

**Morpho (optional, off by default).** If you turn on Morpho in Settings, Veynt asks Morpho's public API (api.morpho.org) which Morpho markets your watched addresses use, at most every 3 hours and when you press refresh. That request contains the wallet address, and Morpho can see your IP address. Positions are then read on-chain through your RPCs. Morpho is always off while Own RPC only is on, and Veynt deletes its saved list of Morpho markets when you turn Morpho off or remove a wallet. Spark positions are read the same way as Aave, through the same RPCs, with nothing extra shared.

**What it never does.** No accounts, no analytics, no tracking, no ads, no selling data. It never asks for or handles private keys, seed phrases, signatures or wallet connections, and it cannot move funds.

**Contact.** Questions: veyntapp@gmail.com · https://veynt.app
