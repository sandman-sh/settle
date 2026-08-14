<p align="center">
  <img src="./public/settle-banner.svg" alt="settle — pay on XRPL, prove on Flare, settle with confidence" width="100%" />
</p>

<h1 align="center">settle</h1>

<p align="center">
  Cross-chain escrow for XRP Ledger payments and Flare settlement.
</p>

<p align="center">
  <a href="https://coston2-explorer.flare.network/address/0x8689F95860A33611bCa3A8AEd41Cc501298727AF">Coston2 contract</a>
  · <a href="https://testnet.xrpl.org/">XRPL Testnet</a>
  · <a href="https://dev.flare.network/">Flare Developer Hub</a>
</p>

> Pay in XRP. Verify the payment with Flare Data Connector. Release escrowed C2FLR on Flare.

![settle transaction flow](./public/settle-flow.svg)

## Overview

`settle` creates a trust-minimized settlement path between the XRP Ledger and Flare:

1. A beneficiary connects a Flare wallet, enters their XRPL Testnet receiving address, and deposits native C2FLR into `XrpEscrow` on Flare Coston2.
2. The app creates a payment room and invite link for the payer.
3. A payer opens the link and sends the exact XRP amount to the beneficiary's XRPL Testnet destination.
4. The payment includes a deterministic 32-byte `MemoData` reference generated for that escrow.
5. The service requests a real XRP Payment attestation through Flare Data Connector (FDC).
6. The beneficiary submits the resulting Merkle proof to the Flare contract.
7. The contract validates the proof and releases the locked C2FLR to the beneficiary.

The contract is the source of truth for custody and settlement conditions. The API only prepares the FDC request, pays the request fee, waits for finalization, and returns the proof.

## Wallet roles

| Role | Wallets | Available actions |
| --- | --- | --- |
| Beneficiary | OKX or another injected EVM wallet on Coston2 | Create the escrow, choose the XRPL receiving address, copy the invite link, and release C2FLR |
| Payer | GemWallet, Crossmark, or another XRPL Testnet wallet | Open the invite link, connect XRPL, send XRP, and start payment verification |

The beneficiary screen never exposes payer actions. After creating an escrow it shows only the shared-room status and invite link. XRPL connection, payment, transaction-hash entry, and FDC verification controls are available only inside the payer invite room.

## What is held where?

This distinction is central to the design:

| Asset | Network | Custody |
| --- | --- | --- |
| XRP payment | XRPL Testnet | Sent directly to the beneficiary's per-escrow XRPL address |
| Settlement collateral | Flare Coston2 | Locked inside `XrpEscrow` until release or refund |
| Payment evidence | Flare Data Connector | Attested and verified on Flare |

`XrpEscrow` does not attempt to hold native XRP. XRPL payments are finalized directly into the beneficiary's XRPL wallet, while the Flare contract holds the C2FLR settlement leg and releases it only when Flare verifies the corresponding XRP Payment.

## Why Flare is essential

The integration is built around Flare primitives rather than a wallet balance lookup or a centralized “payment received” flag:

- **Flare Data Connector Payment attestation** reads an XRP Ledger Payment and makes its structured result available to smart contracts.
- **FDC Merkle proof verification** is performed inside `XrpEscrow` through the Coston2 `ContractRegistry` and `IFdcVerification`.
- **Flare settlement custody** keeps the collateral on the EVM chain where the release rules are enforced.
- **XRPL interoperability** connects an external XRP payment to an on-chain Flare state transition using the transaction ID, receiving address, amount, payment reference, and status.

## Product flow

### 1. Create an escrow

The beneficiary connects an EVM wallet to Flare Coston2 and supplies:

- beneficiary address;
- XRP amount;
- escrowed C2FLR amount;
- expiry duration.

The frontend hashes the configured XRPL destination and the generated payment reference before calling:

```solidity
createEscrow(
    address beneficiary,
    uint256 xrpDrops,
    bytes32 destinationAddressHash,
    bytes32 paymentReference,
    uint64 deadline
) payable
```

The transaction value is the C2FLR collateral held by the contract.

### 2. Send the XRP payment

The payer connects an XRPL Testnet browser wallet. The app supports GemWallet and Crossmark, and keeps a transaction-hash entry path for payments sent from another wallet.

The payment uses:

- the exact XRP amount converted to drops;
- the beneficiary's per-escrow XRPL Testnet receiving address;
- the escrow reference as exactly 64 hexadecimal characters in `MemoData`.

The app waits for the XRPL transaction to be validated before continuing.

### 3. Request the FDC proof

The API receives the validated 64-byte XRPL transaction ID and performs the full FDC lifecycle:

1. calls the XRP Payment verifier `prepareRequest` endpoint;
2. resolves Coston2 system contracts through the Flare registry;
3. pays the FDC request fee through `FdcHub`;
4. waits for the relevant voting round to finalize through `Relay`;
5. retrieves the raw proof from the Coston2 Data Availability service.

### 4. Release or refund

The beneficiary submits the proof to:

```solidity
releaseWithPaymentProof(uint256 escrowId, IPayment.Proof calldata proof)
```

The contract checks the proof and the escrow terms before transferring the locked C2FLR. If the deadline passes without a valid payment, the creator can call `refund`.

## Contract verification rules

An escrow can be released only when all of these checks pass:

- the escrow is still open;
- the caller is the recorded beneficiary;
- Flare's `IFdcVerification.verifyPayment` accepts the proof;
- the proof's receiving-address hash matches the escrow;
- the standard payment reference matches the escrow reference;
- the received XRP amount is at least the escrow amount in drops;
- the payment is marked `oneToOne`;
- the XRPL payment status is successful;
- the escrow status is changed before the external C2FLR transfer.

This prevents a valid payment for another destination, amount, reference, or escrow from releasing the wrong collateral.

## Current deployment

The working contract is deployed on Flare Coston2:

| Component | Address / URL |
| --- | --- |
| `XrpEscrow` | [`0x8689F95860A33611bCa3A8AEd41Cc501298727AF`](https://coston2-explorer.flare.network/address/0x8689F95860A33611bCa3A8AEd41Cc501298727AF) |
| Coston2 RPC | [`https://coston2-api.flare.network/ext/C/rpc`](https://coston2-api.flare.network/ext/C/rpc) |
| Coston2 explorer | [`coston2-explorer.flare.network`](https://coston2-explorer.flare.network/) |
| XRPL Testnet explorer | [`testnet.xrpl.org`](https://testnet.xrpl.org/) |
| XRP Payment verifier | [`fdc-verifiers-testnet.flare.network`](https://fdc-verifiers-testnet.flare.network/verifier/xrp/api-doc) |
| Coston2 Data Availability | [`ctn2-data-availability.flare.network`](https://ctn2-data-availability.flare.network/) |

The deployed address is configured through `VITE_ESCROW_CONTRACT`; it is not hard-coded into the frontend.

## Architecture

```text
┌──────────────────────┐       Payment + MemoData       ┌─────────────────────┐
│  XRPL Testnet wallet │ ──────────────────────────────▶│ XRPL receiving addr │
└──────────────────────┘                                └──────────┬──────────┘
                                                                    │
                                                                    │ transaction ID
                                                                    ▼
┌──────────────────────┐  prepare / fee / finalization  ┌─────────────────────┐
│  settle API           │ ──────────────────────────────▶│ Flare Data Connector│
│  Express + ethers     │ ◀─────────────────────────────│ payment proof       │
└──────────┬───────────┘                                └─────────────────────┘
           │ proof returned
           ▼
┌──────────────────────┐       verify + release         ┌─────────────────────┐
│  Flare Coston2 wallet│ ──────────────────────────────▶│ XrpEscrow contract  │
│  beneficiary signer  │                                │ holds C2FLR         │
└──────────────────────┘                                └─────────────────────┘
```

### Runtime components

| Layer | Implementation | Responsibility |
| --- | --- | --- |
| Web client | React, Vite, TypeScript | Wallet connection, escrow creation, payment signing, proof submission |
| EVM wallet | OKX Wallet or injected EVM provider | Coston2 network setup, escrow deposit, proof release |
| XRPL wallet | GemWallet or Crossmark | XRPL Testnet sign-in and Payment transaction |
| API | Express, `ethers`, `tsx` | FDC request preparation, fees, voting-round polling, proof retrieval |
| Settlement contract | Solidity 0.8.25 | C2FLR custody, proof validation, release, refund |
| External data | Flare Data Connector | Structured XRP Payment attestation |

## Repository layout

```text
.
├── contracts/
│   └── XrpEscrow.sol          # Flare escrow and proof validation
├── scripts/
│   └── deploy.cjs             # Hardhat Coston2 deployment script
├── server/
│   └── index.ts               # FDC request and proof API
├── public/
│   ├── settle-banner.svg      # Repository hero artwork
│   ├── settle-flow.svg        # Transaction flow artwork
│   └── favicon.svg            # Browser icon
├── src/
│   ├── App.tsx                # Landing page and escrow workflow
│   ├── styles.css             # Main application styling
│   ├── landing.css            # Animated landing page styling
│   └── xrpl.css               # XRPL wallet controls
├── hardhat.config.cjs         # Solidity compiler and Coston2 network
├── vite.config.ts             # Frontend dev server on port 5174
└── .env.example               # Safe configuration template
```

## Requirements

- Node.js 18 or newer;
- npm;
- an EVM browser wallet such as OKX Wallet;
- an XRPL browser wallet such as GemWallet or Crossmark;
- C2FLR on a Coston2 testnet address for gas and the escrow deposit;
- XRP on an XRPL Testnet address for the payment;
- a funded Coston2 server/deployer key for FDC request fees.

Use separate testnet credentials. Never reuse a mainnet seed phrase or private key.

## Local setup

### 1. Clone the repository

```bash
git clone https://github.com/sandman-sh/settle.git
cd settle
```

If you already have the repository locally, open a terminal in its root directory instead.

### 2. Install dependencies

```powershell
npm.cmd install
```

### 3. Create environment configuration

Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

macOS/Linux:

```bash
cp .env.example .env
```

Set the values in `.env`:

| Variable | Required | Description |
| --- | --- | --- |
| `VITE_ESCROW_CONTRACT` | yes | Deployed `XrpEscrow` address on Coston2 |
| `VITE_XRPL_DESTINATION` | no | Default XRPL Testnet address used to prefill new rooms; each escrow can override it |
| `VITE_API_URL` | no | Browser API origin; defaults to `http://localhost:8787` |
| `VITE_XRPL_WSS` | no | XRPL WebSocket endpoint; defaults to the public Testnet endpoint |
| `PRIVATE_KEY` | yes for deploy/API | Dedicated Coston2 key used for deployment and FDC request fees |
| `COSTON2_RPC_URL` | no | Coston2 RPC; defaults to the public Flare endpoint |
| `VERIFIER_API_KEY` | no | FDC verifier API key, when required by the verifier service |
| `SUPABASE_URL` | yes for persistence | Supabase project URL used by the server |
| `SUPABASE_SERVICE_ROLE_KEY` | yes for persistence | Server-only key used by the API for room and proof-job writes; never expose it to Vite |
| `VITE_SUPABASE_URL` | optional | Supabase project URL for optional browser features |
| `VITE_SUPABASE_ANON_KEY` | optional | Supabase public anon key; it cannot replace the server-only key |

`.env` is ignored by Git. Keep it local and never place private keys in frontend source code.

### 4. Run the web client

```powershell
npm.cmd run dev
```

Open [http://localhost:5174](http://localhost:5174).

### 5. Run the FDC API

In a second terminal:

```powershell
npm.cmd run server
```

The API listens on [http://localhost:8787](http://localhost:8787).

Health check:

```text
GET http://localhost:8787/api/health
```

Expected response:

```json
{
  "ok": true,
  "network": "coston2",
  "fdc": "xrp-payment"
}
```

## Deploy the contract

Make sure the Coston2 deployer address has C2FLR, then compile and deploy:

```powershell
npm.cmd run compile
npm.cmd run deploy:coston2
```

Copy the printed address into `VITE_ESCROW_CONTRACT` and restart Vite. The deployment script uses the private key only through Hardhat's local environment configuration.

## Use the application

1. Open the web client and select **Enter settle**.
2. Connect OKX Wallet and approve adding or switching to Flare Coston2 if prompted.
3. Enter the beneficiary Flare address and the beneficiary's XRPL Testnet address, plus the XRP amount, C2FLR collateral, and expiry.
4. Create the escrow and approve the Coston2 transaction.
5. Copy the generated payment-room invite link and send it to the payer.
6. The payer opens the link and connects GemWallet or Crossmark on XRPL Testnet. No OKX connection is required for the payer.
7. The payer approves the exact XRP Payment. The room uses the escrow-specific `MemoData` and beneficiary destination.
8. The payer starts FDC verification from the payer room. The beneficiary window receives the shared proof status.
9. The beneficiary approves the release transaction from the Flare wallet.
10. Confirm the `EscrowReleased` event and the C2FLR transfer in the Coston2 explorer.

If payment was sent from a wallet that is not supported in the browser, paste the validated XRPL transaction hash into the payment room. The proof request still uses the real XRPL transaction.

### Payment room persistence

The API persists shared room metadata, transaction IDs, proof status, and release events in Supabase when `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are configured. The service-role key is used only on the server and is protected by Row Level Security. If the key or schema is not configured yet, the API explicitly reports `database: "memory"` and uses a local in-memory adapter so the browser flow remains testable; those rooms disappear when the API restarts. Neither private keys nor escrow funds belong in the database.

### Enable persistent Supabase rooms

1. Open the Supabase SQL Editor for your project.
2. Run [`supabase/schema.sql`](./supabase/schema.sql).
3. Set `SUPABASE_URL` to the same project URL in `.env`.
4. Add the server-only `SUPABASE_SERVICE_ROLE_KEY` from Supabase Project Settings → API to `.env`.
5. Restart the API and confirm `GET /api/health` returns `database: "supabase"` and `persistenceReady: true`.

The browser may use `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` for future realtime subscriptions, but room writes must remain behind the API. Never expose `SUPABASE_SERVICE_ROLE_KEY` to Vite or commit it.

## API reference

### `GET /api/health`

Returns service and network status.

### `POST /api/rooms`

Creates a temporary shared payment room after the on-chain escrow is funded.

### `GET /api/rooms/:roomId`

Returns the room details and the latest payment, proof, and release status.

### `GET /api/rooms/:roomId/events`

Establishes a real-time Server-Sent Events (SSE) stream for `roomId` that broadcasts instant status updates (`room_updated`) to connected clients when payment, proof, or release events occur.

### `POST /api/rooms/:roomId/payment`

Publishes the payer's validated XRPL transaction ID to the shared room.

### `POST /api/rooms/:roomId/proof`

Publishes the FDC proof to the room so the beneficiary can release from their own Flare wallet.

### `POST /api/fdc/proof`

Request:

```json
{
  "transactionId": "64_CHARACTER_UPPERCASE_XRPL_TRANSACTION_ID"
}
```

The server returns a background job ID. The frontend polls the job until the FDC proof is ready, then publishes it to the payment room and ABI-decodes it for `releaseWithPaymentProof`.

## Verification and build checks

```powershell
npm.cmd run build
npm.cmd run compile
```

The build checks TypeScript and produces the Vite bundle. Solidity compilation verifies the contract and Flare periphery interfaces.

## Security notes

- The contract holds native C2FLR; it does not custody native XRP.
- Only the recorded beneficiary can call `releaseWithPaymentProof`.
- The contract validates the FDC proof on-chain rather than trusting the API response.
- Destination, payment reference, amount, one-to-one status, and XRPL success status are checked against the escrow.
- The contract changes the escrow state before sending C2FLR to prevent repeated release.
- The creator can recover collateral only after the escrow deadline through `refund`.
- The API key pays FDC request fees but cannot release an escrow.
- Use a dedicated Coston2 private key and keep `.env` outside source control.
- Testnet assets have no real-world value and test ledgers can be reset.

## Roadmap

- Add realtime subscriptions for room updates after the protected API persistence path is enabled.
- Add escrow lookup by ID and event-indexed history.
- Add a hosted API worker with rate limiting and request observability.
- Add a relayer mode so beneficiaries can authorize release without running the local API.
- Add FXRP settlement as an optional Flare-native route for users who want XRP exposure on Flare.
- Add formal contract tests for proof mismatch, replay, expiry, and refund paths.
- Add production deployment configuration with secret management and separate fee-payer permissions.

## Useful references

- [Flare network overview](https://dev.flare.network/network/overview)
- [Flare Data Connector](https://dev.flare.network/fdc/overview)
- [Flare contract registry](https://dev.flare.network/network/guides/flare-contracts-registry)
- [Coston2 explorer](https://coston2-explorer.flare.network/)
- [XRPL Testnet faucets](https://xrpl.org/resources/dev-tools/xrp-faucets)
- [XRPL Testnet explorer](https://testnet.xrpl.org/)
- [GemWallet](https://gemwallet.app/)
- [Crossmark](https://crossmark.io/)

## Contributing

Issues and pull requests are welcome. For changes that affect custody or proof validation, include:

- the user-visible behavior;
- the contract or API surface that changed;
- the network used for verification;
- reproduction steps and transaction links where applicable;
- the security implications and test coverage.
