import { useEffect, useMemo, useState } from "react";
import {
  AbiCoder,
  BrowserProvider,
  Contract,
  keccak256,
  parseEther,
  toUtf8Bytes,
} from "ethers";
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  CircleDollarSign,
  Clock3,
  Copy,
  ExternalLink,
  Home,
  LockKeyhole,
  ShieldCheck,
  Sparkles,
  Wallet,
  Zap,
} from "lucide-react";

const CONTRACT_ADDRESS = import.meta.env.VITE_ESCROW_CONTRACT as string;
const XRPL_DESTINATION = import.meta.env.VITE_XRPL_DESTINATION as string;
const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8787";
const COSTON2 = "https://coston2-explorer.flare.network/address/";
const XRPL_EXPLORER = "https://testnet.xrpl.org/transactions/";
type InjectedProvider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<any>;
};
const COSTON2_PARAMS = {
  chainId: "0x72",
  chainName: "Flare Coston2",
  nativeCurrency: { name: "Coston2 FLR", symbol: "C2FLR", decimals: 18 },
  rpcUrls: ["https://coston2-api.flare.network/ext/C/rpc"],
  blockExplorerUrls: ["https://coston2-explorer.flare.network"],
};
function getInjectedProvider(): InjectedProvider | undefined {
  const injected = window as Window & {
    okxwallet?: InjectedProvider;
    ethereum?: InjectedProvider;
  };
  return injected.okxwallet || injected.ethereum;
}
function errorCode(error: any) {
  return error?.code ?? error?.data?.originalError?.code;
}

const escrowAbi = [
  "function createEscrow(address beneficiary,uint256 xrpDrops,bytes32 destinationAddressHash,bytes32 paymentReference,uint64 deadline) payable returns (uint256)",
  "function releaseWithPaymentProof(uint256 escrowId,(bytes32[] merkleProof,(bytes32 attestationType,bytes32 sourceId,uint64 votingRound,uint64 lowestUsedTimestamp,(bytes32 transactionId,uint256 inUtxo,uint256 utxo) requestBody,(uint64 blockNumber,uint64 blockTimestamp,bytes32 sourceAddressHash,bytes32 sourceAddressesRoot,bytes32 receivingAddressHash,bytes32 intendedReceivingAddressHash,int256 spentAmount,int256 intendedSpentAmount,int256 receivedAmount,int256 intendedReceivedAmount,bytes32 standardPaymentReference,bool oneToOne,uint8 status) responseBody) data) proof)",
  "function refund(uint256 escrowId)",
  "error InvalidAmount()",
  "error InvalidDeadline()",
  "error InvalidStatus()",
  "error NotBeneficiary()",
  "error PaymentMismatch()",
  "error InvalidProof()",
  "event EscrowCreated(uint256 indexed escrowId, address indexed creator, address indexed beneficiary, uint256 flareAmount, uint256 xrpDrops, uint64 deadline)",
  "event EscrowReleased(uint256 indexed escrowId, bytes32 indexed xrplTransactionId, uint256 flareAmount)",
  "event EscrowRefunded(uint256 indexed escrowId, uint256 flareAmount)",
];

type Step = "create" | "pay" | "verify" | "release";
type Role = "beneficiary" | "payer";
type RoomRecord = {
  roomId: string;
  contractAddress: string;
  escrowId: string;
  beneficiaryFlare: string;
  beneficiaryXrpl: string;
  destination: string;
  amount: string;
  xrpDrops: string;
  memo: string;
  deadline: number;
  status: "funded" | "payment-submitted" | "proof-ready" | "released";
  transactionId?: string;
  proof?: any;
  flareTransactionId?: string;
};

function short(value: string) {
  return value ? `${value.slice(0, 7)}…${value.slice(-5)}` : "—";
}
function dropsFromXrp(xrp: string) {
  return Math.round(Number(xrp) * 1_000_000).toString();
}
function fdcStageMessage(stage: string) {
  if (stage === "queued") return "FDC request queued…";
  if (stage === "preparing") return "Preparing the XRP Payment attestation…";
  if (stage === "submitting") return "Submitting the FDC request on Coston2…";
  if (stage === "waiting-round")
    return "Request submitted. Waiting for the FDC voting round to finalize…";
  if (stage === "waiting-proof")
    return "Voting round finalized. Waiting for the proof to become available…";
  if (stage === "complete") return "FDC proof received.";
  return "Checking FDC status…";
}

export default function App() {
  const [openedFromInvite] = useState(() =>
    Boolean(new URLSearchParams(window.location.search).get("room")),
  );
  const [role, setRole] = useState<Role>(
    openedFromInvite ? "payer" : "beneficiary",
  );
  const [wallet, setWallet] = useState("");
  const [xrplWallet, setXrplWallet] = useState("");
  const [xrplProvider, setXrplProvider] = useState<
    "gemwallet" | "crossmark" | ""
  >("");
  const [entered, setEntered] = useState(openedFromInvite);
  const [needsNetwork, setNeedsNetwork] = useState(false);
  const [beneficiary, setBeneficiary] = useState("");
  const [xrplDestination, setXrplDestination] = useState(
    XRPL_DESTINATION || "",
  );
  const [amount, setAmount] = useState("0.25");
  const [memo, setMemo] = useState(() =>
    keccak256(toUtf8Bytes(`settle-${crypto.randomUUID()}`)).slice(2),
  );
  const [duration, setDuration] = useState("24");
  const [escrowId, setEscrowId] = useState("");
  const [roomId, setRoomId] = useState(
    () => new URLSearchParams(window.location.search).get("room") || "",
  );
  const [roomRecord, setRoomRecord] = useState<RoomRecord | null>(null);
  const [roomLoading, setRoomLoading] = useState(openedFromInvite);
  const [xrplTx, setXrplTx] = useState("");
  const [step, setStep] = useState<Step>("create");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");

  const memoHash = useMemo(
    () => `0x${memo.padEnd(64, "0").slice(0, 64)}`,
    [memo],
  );
  const destinationHash = useMemo(
    () => keccak256(toUtf8Bytes(xrplDestination || "")),
    [xrplDestination],
  );
  const xrpDrops = dropsFromXrp(amount);

  useEffect(() => {
    if (!openedFromInvite || !roomId) return;
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(`${API_URL}/api/rooms/${roomId}`);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Payment room could not be loaded.");
        if (cancelled) return;
        setRoomRecord(data);
        setEscrowId(data.escrowId);
        setBeneficiary(data.beneficiaryFlare);
        setXrplDestination(data.destination);
        setAmount(data.amount);
        setMemo(data.memo);
        setXrplTx(data.transactionId || "");
        if (data.proof) {
          sessionStorage.setItem(`proof:${data.escrowId}`, JSON.stringify(data.proof));
          setStep("release");
        } else {
          setStep("pay");
        }
      } catch (e: any) {
        if (!cancelled) setError(e.message || "Payment room could not be loaded.");
      } finally {
        if (!cancelled) setRoomLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [openedFromInvite, roomId]);

  useEffect(() => {
    if (!roomId) return;

    let eventSource: EventSource | null = null;
    let fallbackTimer: number | null = null;

    const handleData = (data: RoomRecord) => {
      setRoomRecord(data);
      if (data.transactionId) setXrplTx(data.transactionId);
      if (data.proof && step !== "release") {
        sessionStorage.setItem(`proof:${data.escrowId}`, JSON.stringify(data.proof));
        setStep("release");
        setMessage("Payment verified by FDC. Release the escrow from your Flare wallet.");
      }
    };

    const fetchLatest = async () => {
      try {
        const response = await fetch(`${API_URL}/api/rooms/${roomId}`, { cache: "no-store" });
        if (response.ok) {
          const data: RoomRecord = await response.json();
          handleData(data);
        }
      } catch {
        // API offline fallback
      }
    };

    fetchLatest();

    try {
      eventSource = new EventSource(`${API_URL}/api/rooms/${roomId}/events`);

      eventSource.addEventListener("room_updated", (event) => {
        try {
          const data: RoomRecord = JSON.parse((event as MessageEvent).data);
          handleData(data);
        } catch {
          // JSON parse guard
        }
      });

      eventSource.onerror = () => {
        if (!fallbackTimer) {
          fallbackTimer = window.setInterval(fetchLatest, 5000);
        }
      };
    } catch {
      fallbackTimer = window.setInterval(fetchLatest, 5000);
    }

    return () => {
      if (eventSource) eventSource.close();
      if (fallbackTimer) window.clearInterval(fallbackTimer);
    };
  }, [roomId, step]);

  async function connect() {
    setError("");
    const injected = getInjectedProvider();
    if (!injected)
      return setError(
        "Install OKX Wallet or MetaMask to connect to Flare Coston2.",
      );
    try {
      const accounts = await injected.request({
        method: "eth_requestAccounts",
      });
      await injected.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: COSTON2_PARAMS.chainId }],
      });
      setNeedsNetwork(false);
      setWallet(accounts[0]);
      setBeneficiary(accounts[0]);
      setEntered(true);
    } catch (e: any) {
      if (errorCode(e) === 4902) {
        setNeedsNetwork(true);
        setError(
          "Flare Coston2 is not in this wallet yet. Add it with the button below.",
        );
      } else if (errorCode(e) === 4001) {
        setError("Connection or network switch was cancelled in your wallet.");
      } else {
        setError(e.message || "Could not connect to the wallet.");
      }
    }
  }

  async function addCoston2() {
    setError("");
    const injected = getInjectedProvider();
    if (!injected)
      return setError("Install OKX Wallet or MetaMask to continue.");
    try {
      await injected.request({
        method: "wallet_addEthereumChain",
        params: [COSTON2_PARAMS],
      });
      await injected.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: COSTON2_PARAMS.chainId }],
      });
      const accounts = await injected.request({ method: "eth_accounts" });
      const activeAccounts = accounts.length
        ? accounts
        : await injected.request({ method: "eth_requestAccounts" });
      setNeedsNetwork(false);
      setWallet(activeAccounts[0]);
      setBeneficiary(activeAccounts[0]);
      setEntered(true);
    } catch (e: any) {
      setError(
        errorCode(e) === 4001
          ? "Network addition was cancelled in your wallet."
          : e.message || "Could not add Flare Coston2.",
      );
    }
  }

  async function connectXrpl() {
    try {
      setBusy(true);
      setError("");
      setMessage("Approve XRPL sign-in in Crossmark…");
      const { default: sdk } = await import("@crossmarkio/sdk");
      const signedIn = await sdk.methods.signInAndWait();
      const signInResponse: any = signedIn.response;
      const address = signInResponse?.address || signInResponse?.data?.address;
      if (!address)
        throw new Error("Crossmark did not return an XRPL address.");
      setXrplWallet(address);
      setMessage(
        "XRPL wallet connected. Confirm the payment details, then send XRP.",
      );
    } catch (e: any) {
      setError(
        e.message ||
          "Install Crossmark and select XRPL Testnet to connect an XRP wallet.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function sendXrp() {
    try {
      setBusy(true);
      setError("");
      setMessage("Review and approve the XRP payment in Crossmark…");
      if (!xrplWallet) throw new Error("Connect an XRPL wallet first.");
      const { default: sdk } = await import("@crossmarkio/sdk");
      const submitted = await sdk.methods.signAndSubmitAndWait({
        TransactionType: "Payment",
        Account: xrplWallet,
        Destination: xrplDestination,
        Amount: xrpDrops,
        Memos: [{ Memo: { MemoData: memo } }],
      } as any);
      const submittedResponse: any = submitted.response;
      const response =
        submittedResponse?.data?.resp ||
        submittedResponse?.resp ||
        submittedResponse;
      const hash = response?.result?.hash || response?.hash;
      if (!hash)
        throw new Error("The XRPL wallet did not return a transaction hash.");
      setXrplTx(hash);
      setMessage(
        "XRP payment submitted. Wait for XRPL confirmation, then verify it with FDC.",
      );
      await waitForXrplValidation(hash);
      setMessage("XRP payment confirmed successfully. Verify it with FDC.");
    } catch (e: any) {
      setError(
        e.message || "The XRP payment was rejected or could not be submitted.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function createEscrow() {
    try {
      setBusy(true);
      setError("");
      setMessage("Confirm the escrow deposit in your wallet…");
      if (!wallet) {
        await connect();
        setBusy(false);
        setMessage(
          "Wallet connected. Review the escrow details and create it.",
        );
        return;
      }
      if (memo.length !== 64)
        throw new Error(
          "MemoData must contain exactly 64 hexadecimal characters.",
        );
      if (
        !CONTRACT_ADDRESS ||
        CONTRACT_ADDRESS === "0x0000000000000000000000000000000000000000"
      )
        throw new Error(
          "The escrow contract is not configured. Set VITE_ESCROW_CONTRACT and restart the app.",
        );
      if (
        !/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(xrplDestination)
      )
        throw new Error(
          "Enter a valid XRPL Testnet beneficiary address before creating the escrow.",
        );
      const provider = new BrowserProvider(getInjectedProvider() as any);
      const signer = await provider.getSigner();
      const contract = new Contract(CONTRACT_ADDRESS, escrowAbi, signer);
      const deadline = Math.floor(Date.now() / 1000) + Number(duration) * 3600;
      const tx = await contract.createEscrow(
        beneficiary || wallet,
        xrpDrops,
        destinationHash,
        memoHash,
        deadline,
        { value: parseEther("0.01") },
      );
      setMessage("Waiting for the Flare transaction…");
      const receipt = await tx.wait();
      const created = receipt.logs.find(
        (log: any) => log.fragment?.name === "EscrowCreated",
      );
      const createdEscrowId = created?.args?.escrowId?.toString() || "0";
      setEscrowId(createdEscrowId);
      const roomResponse = await fetch(`${API_URL}/api/rooms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contractAddress: CONTRACT_ADDRESS,
          escrowId: createdEscrowId,
          beneficiaryFlare: beneficiary || wallet,
          beneficiaryXrpl: xrplDestination,
          destination: xrplDestination,
          amount,
          xrpDrops,
          memo,
          deadline,
        }),
      });
      const room = await roomResponse.json();
      if (!roomResponse.ok)
        throw new Error(room.error || "Escrow created, but the payment room could not be opened.");
      setRoomId(room.roomId);
      setRoomRecord(room);
      window.history.replaceState(
        {},
        "",
        `${window.location.pathname}?room=${encodeURIComponent(room.roomId)}`,
      );
      setStep("pay");
      setMessage(
        "Escrow funded. Send the exact XRP amount with the invoice memo.",
      );
    } catch (e: any) {
      setError(e.shortMessage || e.message || "Could not create escrow.");
    } finally {
      setBusy(false);
    }
  }

  async function connectXrplAny() {
    try {
      setBusy(true);
      setError("");
      setMessage("Checking for an XRPL browser wallet…");
      const gem = await import("@gemwallet/api");
      const installed = await gem.isInstalled();
      if (installed.result?.isInstalled) {
        const network = await gem.getNetwork();
        if (network.result?.network && network.result.network !== "Testnet")
          throw new Error(
            "Switch GemWallet to XRPL Testnet, then connect again.",
          );
        const addressResponse = await gem.getAddress();
        const address = addressResponse.result?.address;
        if (!address)
          throw new Error("GemWallet did not return an XRPL address.");
        setXrplWallet(address);
        setXrplProvider("gemwallet");
        setMessage(
          "GemWallet connected on XRPL Testnet. Confirm the payment details, then send XRP.",
        );
        return;
      }
      const { default: sdk } = await import("@crossmarkio/sdk");
      const signedIn = await sdk.methods.signInAndWait();
      const response: any = signedIn.response;
      const address = response?.address || response?.data?.address;
      if (!address)
        throw new Error(
          "No XRPL browser wallet was found. Install GemWallet or Crossmark.",
        );
      setXrplWallet(address);
      setXrplProvider("crossmark");
      setMessage(
        "Crossmark connected. Confirm the payment details, then send XRP.",
      );
    } catch (e: any) {
      setError(
        e.message || "Install GemWallet or Crossmark and select XRPL Testnet.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function sendXrpAny() {
    try {
      setBusy(true);
      setError("");
      setMessage("Review and approve the XRP payment in your wallet…");
      if (!xrplWallet) throw new Error("Connect an XRPL wallet first.");
      if (xrplWallet === xrplDestination) {
        throw new Error(
          "The payer wallet and XRP receiving destination are the same. Use a different XRPL Testnet destination wallet.",
        );
      }
      let hash = "";
      if (xrplProvider === "gemwallet") {
        const gem = await import("@gemwallet/api");
        const submitted = await gem.sendPayment({
          amount: xrpDrops,
          destination: xrplDestination,
          memos: [{ memo: { memoData: memo } }],
        });
        hash = submitted.result?.hash || "";
      } else {
        const { default: sdk } = await import("@crossmarkio/sdk");
        const submitted = await sdk.methods.signAndSubmitAndWait({
          TransactionType: "Payment",
          Account: xrplWallet,
          Destination: xrplDestination,
          Amount: xrpDrops,
          Memos: [{ Memo: { MemoData: memo } }],
        } as any);
        const response: any = submitted.response;
        const result = response?.data?.resp || response?.resp || response;
        hash = result?.result?.hash || result?.hash || "";
      }
      if (!hash)
        throw new Error("The XRPL wallet did not return a transaction hash.");
      setXrplTx(hash);
      if (roomId) {
        const roomResponse = await fetch(`${API_URL}/api/rooms/${roomId}/payment`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ transactionId: hash }),
        });
        if (roomResponse.ok) setRoomRecord(await roomResponse.json());
      }
      setMessage(
        "XRP payment submitted. Wait for XRPL confirmation, then verify it with FDC.",
      );
    } catch (e: any) {
      setError(
        e.message || "The XRP payment was rejected or could not be submitted.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function waitForXrplValidation(hash: string) {
    const { Client } = await import("xrpl");
    const client = new Client(
      import.meta.env.VITE_XRPL_WSS || "wss://s.altnet.rippletest.net:51233",
    );
    try {
      await client.connect();
      for (let attempt = 0; attempt < 30; attempt += 1) {
        try {
          const result: any = await client.request({
            command: "tx",
            transaction: hash,
            binary: false,
          });
          if (result.result?.validated) return;
        } catch {
          // The transaction may not be indexed yet.
        }
        await new Promise((resolve) => setTimeout(resolve, 4000));
      }
      throw new Error(
        "The payment was submitted but XRPL validation is taking longer than expected. You can verify it after a few seconds.",
      );
    } finally {
      await client.disconnect();
    }
  }

  async function verifyPayment() {
    try {
      setBusy(true);
      setError("");
      setMessage("Starting the FDC payment verification…");
      const response = await fetch(`${API_URL}/api/fdc/proof`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transactionId: xrplTx }),
      });
      const initial = await response.json();
      if (!response.ok)
        throw new Error(
          initial.error || "FDC could not verify this transaction yet.",
        );

      let data = initial.proof;
      if (response.status === 202 && initial.jobId) {
        let complete = false;
        for (let attempt = 0; attempt < 120; attempt += 1) {
          const statusResponse = await fetch(
            `${API_URL}/api/fdc/proof/${initial.jobId}`,
            { cache: "no-store" },
          );
          const status = await statusResponse.json();
          if (!statusResponse.ok)
            throw new Error(status.error || "FDC job status could not be read.");
          setMessage(fdcStageMessage(status.stage));
          if (status.status === "complete") {
            data = status.proof;
            complete = true;
            break;
          }
          if (status.status === "error")
            throw new Error(status.error || "FDC request failed.");
          await new Promise((resolve) => setTimeout(resolve, 5000));
        }
        if (!complete || !data)
          throw new Error(
            "FDC verification is taking longer than expected. Wait a little longer and try the same transaction again.",
          );
      }
      if (!data) throw new Error("FDC returned an empty proof.");
      sessionStorage.setItem(`proof:${escrowId}`, JSON.stringify(data));
      if (roomId) {
        const roomResponse = await fetch(`${API_URL}/api/rooms/${roomId}/proof`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ transactionId: xrplTx, proof: data }),
        });
        if (roomResponse.ok) setRoomRecord(await roomResponse.json());
      }
      setStep("release");
      setMessage(
        "FDC proof received. Release the escrow from the beneficiary wallet.",
      );
    } catch (e: any) {
      setError(e.message || "Verification failed.");
    } finally {
      setBusy(false);
    }
  }

  async function release() {
    try {
      setBusy(true);
      setError("");
      setMessage("Confirm the release transaction in your wallet…");
      const raw = sessionStorage.getItem(`proof:${escrowId}`);
      if (!raw) throw new Error("Proof expired. Verify the XRP payment again.");
      const proof = JSON.parse(raw);
      const provider = new BrowserProvider(getInjectedProvider() as any);
      const signer = await provider.getSigner();
      const contract = new Contract(CONTRACT_ADDRESS, escrowAbi, signer);
      const abi = contract.interface;
      const responseType =
        "tuple(bytes32 attestationType,bytes32 sourceId,uint64 votingRound,uint64 lowestUsedTimestamp,tuple(bytes32 transactionId,uint256 inUtxo,uint256 utxo) requestBody,tuple(uint64 blockNumber,uint64 blockTimestamp,bytes32 sourceAddressHash,bytes32 sourceAddressesRoot,bytes32 receivingAddressHash,bytes32 intendedReceivingAddressHash,int256 spentAmount,int256 intendedSpentAmount,int256 receivedAmount,int256 intendedReceivedAmount,bytes32 standardPaymentReference,bool oneToOne,uint8 status) responseBody)";
      const data = abiDecode(responseType, proof.response_hex);
      const tx = await contract.releaseWithPaymentProof(escrowId, {
        merkleProof: proof.proof,
        data,
      });
      setMessage("Waiting for the release to settle on Flare…");
      await tx.wait();
      if (roomId) {
        const roomResponse = await fetch(`${API_URL}/api/rooms/${roomId}/released`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ transactionId: tx.hash }),
        });
        if (roomResponse.ok) setRoomRecord(await roomResponse.json());
      }
      setStep("release");
      setMessage("Escrow released successfully.");
    } catch (e: any) {
      setError(e.shortMessage || e.message || "Release failed.");
    } finally {
      setBusy(false);
    }
  }

  function copy(value: string, name: string) {
    navigator.clipboard.writeText(value);
    setCopied(name);
    setTimeout(() => setCopied(""), 1200);
  }

  function goHome() {
    setRoomId("");
    setRoomRecord(null);
    setStep("create");
    setEntered(false);
    setRole("beneficiary");
    setMessage("");
    setError("");
    window.history.pushState({}, "", window.location.pathname);
  }

  const stepIndex = { create: 0, pay: 1, verify: 2, release: 3 }[step];
  const inviteLink = roomId
    ? `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(roomId)}`
    : "";

  if (openedFromInvite && roomLoading)
    return (
      <main className="room-loading">
        <div className="room-loading-card">
          <span className="live-dot" />
          <h1>Loading payment room</h1>
          <p>Reading the escrow details from the settle service…</p>
        </div>
      </main>
    );

  if (openedFromInvite && !roomRecord && error)
    return (
      <main className="room-loading">
        <div className="room-loading-card">
          <h1>Payment room unavailable</h1>
          <p>{error}</p>
        </div>
      </main>
    );

  if (!entered)
    return (
      <Landing
        role={role}
        onConnect={connect}
        onConnectXrpl={connectXrplAny}
        xrplWallet={xrplWallet}
        xrplProvider={xrplProvider}
        onAddNetwork={addCoston2}
        needsNetwork={needsNetwork}
        error={error}
        onGoHome={goHome}
      />
    );

  if (role === "payer" && roomRecord)
    return (
      <PayerRoom
        room={roomRecord}
        xrplWallet={xrplWallet}
        xrplProvider={xrplProvider}
        xrplTx={xrplTx}
        step={step}
        busy={busy}
        message={message}
        error={error}
        copied={copied}
        onConnect={connectXrplAny}
        onSend={sendXrpAny}
        onVerify={verifyPayment}
        onCopy={copy}
        onSetTx={setXrplTx}
        onGoHome={goHome}
      />
    );

  return (
    <main>
      <nav className="nav">
        <div className="brand" onClick={goHome} style={{ cursor: "pointer" }} title="Go Home">
          <img src="/logo.jpg" alt="Settle Logo" className="brand-mark-img" />
          <span>settle</span>
        </div>
        <div className="nav-right">
          <button className="wallet-btn" onClick={goHome} style={{ margin: 0, marginRight: 4 }} title="Go Home">
            <Home size={14} /> Home
          </button>
          <span className="network-dot" /> Coston2{" "}
          {role === "payer" && <button className="xrpl-nav-btn" onClick={connectXrplAny}>
            <span className="xrp-nav-mark">✕</span>{" "}
            {xrplWallet ? short(xrplWallet) : "Connect XRP wallet"}
          </button>}
          <button className="wallet-btn" onClick={connect}>
            {wallet ? (
              <>
                <Wallet size={15} /> {short(wallet)}
              </>
            ) : (
              <>
                <Wallet size={15} /> Connect wallet
              </>
            )}
          </button>
        </div>
      </nav>
      <section className="hero">
        <div className="eyebrow">
          <span className="live-dot" /> LIVE ON FLARE COSTON2
        </div>
        <h1>
          Payments that settle
          <br />
          <em>across chains.</em>
        </h1>
        <p>
          Lock funds on Flare. Confirm payment on the XRP Ledger.
          <br />
          Release value only when the network proves it happened.
        </p>
      </section>
      <section className="workspace">
        <div className="panel form-panel">
          <div className="panel-top">
            <div>
              <div className="label">CREATE ESCROW</div>
              <h2>New payment</h2>
            </div>
            <div className="secure">
              <ShieldCheck size={16} /> FDC secured
            </div>
          </div>
          <label>
            Beneficiary wallet <span>Flare address</span>
          </label>
          <div className="input-wrap">
            <Wallet size={16} />
            <input
              value={beneficiary}
              onChange={(e) => setBeneficiary(e.target.value)}
              placeholder="0x…"
            />
          </div>
          <label>
            Beneficiary XRP wallet <span>XRPL Testnet address</span>
          </label>
          <div className="input-wrap">
            <CircleDollarSign size={16} />
            <input
              value={xrplDestination}
              onChange={(e) => setXrplDestination(e.target.value.trim())}
              placeholder="r…"
            />
          </div>
          {xrplWallet && (
            <button
              className="inline-action"
              type="button"
              onClick={() => setXrplDestination(xrplWallet)}
            >
              Use connected XRPL wallet: {short(xrplWallet)}
            </button>
          )}
          <div className="row">
            <div className="field">
              <label>
                XRP amount <span>XRPL testnet</span>
              </label>
              <div className="input-wrap">
                <CircleDollarSign size={16} />
                <input
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  inputMode="decimal"
                />
                <b>XRP</b>
              </div>
            </div>
            <div className="field">
              <label>Expires in</label>
              <div className="input-wrap">
                <Clock3 size={16} />
                <select
                  value={duration}
                  onChange={(e) => setDuration(e.target.value)}
                >
                  <option value="1">1 hour</option>
                  <option value="24">24 hours</option>
                  <option value="72">3 days</option>
                  <option value="168">7 days</option>
                </select>
              </div>
            </div>
          </div>
          <label>
            Payment MemoData <span>64 hex characters</span>
          </label>
          <div className="input-wrap">
            <LockKeyhole size={16} />
            <input
              value={memo}
              onChange={(e) =>
                setMemo(
                  e.target.value.replace(/[^a-fA-F0-9]/g, "").slice(0, 64),
                )
              }
              maxLength={64}
            />
            <button className="copy" onClick={() => copy(memo, "memo")}>
              {copied === "memo" ? <Check size={15} /> : <Copy size={15} />}
            </button>
          </div>
          <div className="destination">
            <div>
              <span className="mini-label">XRPL TESTNET DESTINATION</span>
              <strong>{short(xrplDestination)}</strong>
            </div>
            <a
              href={`https://testnet.xrpl.org/accounts/${xrplDestination}`}
              target="_blank"
            >
              View <ExternalLink size={13} />
            </a>
          </div>
          {roomId && (
            <div className="invite-card">
              <div>
                <span className="mini-label">PAYMENT ROOM</span>
                <strong>Share this link with the payer</strong>
                <p>The payer connects only an XRPL wallet and sees the locked payment details.</p>
              </div>
              <button className="copy-link-button" onClick={() => copy(inviteLink, "invite")}>
                {copied === "invite" ? <Check size={14} /> : <Copy size={14} />}
                {copied === "invite" ? "Copied" : "Copy invite link"}
              </button>
            </div>
          )}
          <div className="summary">
            <div>
              <span>Escrow deposit</span>
              <strong>0.01 FLR</strong>
            </div>
            <div>
              <span>Required payment</span>
              <strong>{amount || "0"} XRP</strong>
            </div>
          </div>
          {step === "create" ? (
            <button className="primary" disabled={busy} onClick={createEscrow}>
              {busy ? "Creating…" : "Create funded escrow"}{" "}
              <ArrowUpRight size={17} />
            </button>
          ) : (
            <button className="secondary" onClick={() => setStep("create")}>
              Escrow #{escrowId} created
            </button>
          )}
          {error && <div className="error">{error}</div>}
          {message && <div className="message">{message}</div>}
        </div>
        <div className="panel flow-panel">
          <div className="label">HOW IT SETTLES</div>
          <h2>One proof. One release.</h2>
          <div className="timeline">
            {[
              [
                "create",
                "Escrow funded",
                "Your FLR is held by the Flare contract.",
              ],
              [
                "pay",
                "Payment sent",
                "Send XRP to the destination with your memo.",
              ],
              [
                "verify",
                "Payment verified",
                "FDC reads and attests to the XRPL transaction.",
              ],
              [
                "release",
                "Funds released",
                "The beneficiary claims the locked FLR.",
              ],
            ].map(([key, title, desc], i) => (
              <div
                className={`timeline-item ${i < stepIndex ? "done" : ""} ${key === step ? "active" : ""}`}
                key={key}
              >
                <div className="timeline-icon">
                  {i < stepIndex ? <Check size={15} /> : i + 1}
                </div>
                <div>
                  <strong>{title}</strong>
                  <p>{desc}</p>
                </div>
              </div>
            ))}
          </div>
          {step === "pay" && role === "payer" && (
            <div className="pay-card">
              <div className="card-heading">
                <span>PAYMENT DETAILS</span>
                <span
                  className="copy-link"
                  onClick={() => copy(xrplDestination, "dest")}
                >
                  {copied === "dest" ? <Check size={14} /> : <Copy size={14} />}{" "}
                  copy address
                </span>
              </div>
              <div className="xrpl-wallet-actions">
                {xrplWallet ? (
                  <div className="xrpl-connected">
                    <span className="network-dot" /> XRPL wallet connected{" "}
                    <b>{short(xrplWallet)}</b>
                  </div>
                ) : (
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={connectXrplAny}
                  >
                    <Wallet size={15} /> Connect XRPL wallet
                  </button>
                )}
                {xrplWallet && (
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={sendXrpAny}
                  >
                    <ArrowUpRight size={16} /> Add payment · Send {amount} XRP
                    from{" "}
                    {xrplProvider === "gemwallet" ? "GemWallet" : "Crossmark"}
                  </button>
                )}
                <p className="wallet-help">
                  Uses your installed XRPL wallet on XRPL Testnet. Your keys
                  stay in the wallet.
                </p>
              </div>
              <div className="detail">
                <span>Destination</span>
                <b>{xrplDestination || "Set XRPL destination"}</b>
              </div>
              <div className="detail">
                <span>Amount</span>
                <b>{amount} XRP</b>
              </div>
              <div className="detail">
                <span>Memo</span>
                <b>{memo}</b>
              </div>
              <a
                className="xrpl-link"
                href={`https://testnet.xrpl.org/accounts/${xrplDestination}`}
                target="_blank"
              >
                Open XRPL testnet <ExternalLink size={14} />
              </a>
              <label className="tx-label">
                After sending, paste the XRPL transaction hash
              </label>
              <input
                className="tx-input"
                placeholder="e.g. 7A4…"
                value={xrplTx}
                onChange={(e) => setXrplTx(e.target.value)}
              />
              <button
                className="primary"
                disabled={!xrplTx || busy}
                onClick={verifyPayment}
              >
                {busy ? "Checking FDC…" : "Verify XRP payment"}{" "}
                <ArrowUpRight size={17} />
              </button>
            </div>
          )}
          {step === "pay" && role === "beneficiary" && (
            <div className="pay-card beneficiary-wait-card">
              <div className="card-heading">
                <span>PAYMENT ROOM READY</span>
                <span className="secure"><ShieldCheck size={14} /> Beneficiary view</span>
              </div>
              <div className="beneficiary-wait-icon"><Clock3 size={21} /></div>
              <strong>Waiting for the payer</strong>
              <p>Share the invite link. The payer connects an XRPL wallet from their own device and sends the payment.</p>
              <button className="copy-link-button" onClick={() => copy(inviteLink, "invite")}>
                {copied === "invite" ? <Check size={14} /> : <Copy size={14} />}
                {copied === "invite" ? "Invite link copied" : "Copy invite link"}
              </button>
              <div className="detail"><span>Beneficiary XRP wallet</span><b>{xrplDestination}</b></div>
              <div className="detail"><span>Required payment</span><b>{amount} XRP</b></div>
              <div className="wallet-help">No XRP wallet connection or payment is required in this beneficiary window.</div>
            </div>
          )}
          {step === "release" && (
            <div className="release-card">
              <div className="release-icon">
                <Check size={19} />
              </div>
              <div>
                <strong>Payment attested by FDC</strong>
                <p>
                  The proof is ready to be verified on-chain by the escrow
                  contract.
                </p>
              </div>
              <button className="primary" disabled={busy} onClick={release}>
                {busy ? "Releasing…" : "Release funds"}{" "}
                <ArrowUpRight size={17} />
              </button>
              <a href={`${XRPL_EXPLORER}${xrplTx}`} target="_blank">
                View XRP payment <ExternalLink size={13} />
              </a>
            </div>
          )}
        </div>
      </section>
      <footer>
        <span>settle protocol</span>
        <span>Built on Flare · XRPL testnet · Coston2</span>
        <span>
          <a href={COSTON2 + CONTRACT_ADDRESS} target="_blank">
            Contract <ExternalLink size={12} />
          </a>
        </span>
      </footer>
    </main>
  );
}

function PayerRoom({
  room,
  xrplWallet,
  xrplProvider,
  xrplTx,
  step,
  busy,
  message,
  error,
  copied,
  onConnect,
  onSend,
  onVerify,
  onCopy,
  onSetTx,
  onGoHome,
}: {
  room: RoomRecord;
  xrplWallet: string;
  xrplProvider: "gemwallet" | "crossmark" | "";
  xrplTx: string;
  step: Step;
  busy: boolean;
  message: string;
  error: string;
  copied: string;
  onConnect: () => Promise<void>;
  onSend: () => Promise<void>;
  onVerify: () => Promise<void>;
  onCopy: (value: string, name: string) => void;
  onSetTx: (value: string) => void;
  onGoHome: () => void;
}) {
  const paid = room.status !== "funded";
  const verified = room.status === "proof-ready" || room.status === "released" || step === "release";
  return (
    <main className="room-shell">
      <nav className="nav">
        <div className="brand" onClick={onGoHome} style={{ cursor: "pointer" }} title="Go Home">
          <img src="/logo.jpg" alt="Settle Logo" className="brand-mark-img" />
          <span>settle</span>
        </div>
        <div className="nav-right">
          <button className="wallet-btn" onClick={onGoHome} style={{ margin: 0, marginRight: 4 }} title="Go Home">
            <Home size={14} /> Home
          </button>
          <span className="network-dot" /> XRPL Testnet
          <span className="room-role-pill">PAYER ROOM</span>
        </div>
      </nav>
      <section className="room-hero">
        <div className="eyebrow"><span className="live-dot" /> SECURE PAYMENT ROOM</div>
        <h1>Pay the escrow<br /><em>with XRP.</em></h1>
        <p>Connect your XRPL wallet, review the locked details, and send the exact payment to the beneficiary.</p>
      </section>
      <section className="room-grid">
        <div className="panel room-payment-panel">
          <div className="panel-top">
            <div>
              <div className="label">ESCROW #{room.escrowId}</div>
              <h2>Payment details</h2>
            </div>
            <div className="secure"><ShieldCheck size={16} /> Proof required</div>
          </div>
          <div className="detail"><span>Amount</span><b>{room.amount} XRP</b></div>
          <div className="detail"><span>Destination</span><b>{room.destination}</b></div>
          <div className="detail"><span>MemoData</span><b>{room.memo}</b></div>
          <a className="xrpl-link" href={`https://testnet.xrpl.org/accounts/${room.destination}`} target="_blank">
            View beneficiary account <ExternalLink size={14} />
          </a>
          <div className="xrpl-wallet-actions">
            {xrplWallet ? (
              <div className="xrpl-connected">
                <span className="network-dot" /> XRPL wallet connected <b>{short(xrplWallet)}</b>
              </div>
            ) : (
              <button className="secondary" disabled={busy} onClick={onConnect}>
                <Wallet size={15} /> Connect XRPL wallet
              </button>
            )}
            {xrplWallet && !paid && (
              <button className="primary" disabled={busy} onClick={onSend}>
                <ArrowUpRight size={16} /> Send {room.amount} XRP from {xrplProvider === "gemwallet" ? "GemWallet" : "Crossmark"}
              </button>
            )}
          </div>
          <label className="tx-label">XRPL transaction hash</label>
          <input
            className="tx-input"
            placeholder="Paste after sending"
            value={xrplTx}
            onChange={(e) => onSetTx(e.target.value.toUpperCase())}
          />
          <button className="primary" disabled={!xrplTx || busy || verified} onClick={onVerify}>
            {verified ? "Payment verified" : busy ? "Checking FDC…" : "Verify XRP payment"} <ArrowUpRight size={17} />
          </button>
          {error && <div className="error">{error}</div>}
          {message && <div className="message">{message}</div>}
        </div>
        <div className="panel room-status-panel">
          <div className="label">SHARED ESCROW STATUS</div>
          <h2>What happens next</h2>
          <div className="room-status-list">
            <div className={`room-status-row done`}><span><Check size={15} /></span><div><strong>Escrow funded</strong><p>C2FLR is locked on Flare for the beneficiary.</p></div></div>
            <div className={`room-status-row ${paid ? "done" : "active"}`}><span>{paid ? <Check size={15} /> : "2"}</span><div><strong>Send XRP</strong><p>The beneficiary receives XRP at the displayed XRPL address.</p></div></div>
            <div className={`room-status-row ${verified ? "done" : "active"}`}><span>{verified ? <Check size={15} /> : "3"}</span><div><strong>FDC verification</strong><p>Flare checks the real XRPL transaction and MemoData.</p></div></div>
            <div className={`room-status-row ${room.status === "released" ? "done" : ""}`}><span>{room.status === "released" ? <Check size={15} /> : "4"}</span><div><strong>Beneficiary releases C2FLR</strong><p>The beneficiary signs the final Flare transaction.</p></div></div>
          </div>
          {room.status === "released" ? (
            <div className="room-waiting-card" style={{ background: "rgba(34, 197, 94, 0.12)", borderColor: "rgba(34, 197, 94, 0.4)", color: "#4ade80" }}>
              <Check size={18} /> Escrow released! C2FLR has been claimed on Flare by the beneficiary.
            </div>
          ) : verified ? (
            <div className="room-waiting-card">
              <Check size={18} /> Payment verified. The beneficiary can now release the C2FLR escrow.
            </div>
          ) : null}
          <button className="copy-link-button room-copy" onClick={() => onCopy(window.location.href, "room") }>
            {copied === "room" ? <Check size={14} /> : <Copy size={14} />} {copied === "room" ? "Room link copied" : "Copy room link"}
          </button>
        </div>
      </section>
      <footer><span>settle payment room</span><span>XRPL Testnet · Flare Coston2</span><span>Keys stay in your wallet</span></footer>
    </main>
  );
}

function Landing({
  role,
  onConnect,
  onConnectXrpl,
  xrplWallet,
  xrplProvider,
  onAddNetwork,
  needsNetwork,
  error,
  onGoHome,
}: {
  role: Role;
  onConnect: () => Promise<void>;
  onConnectXrpl: () => Promise<void>;
  xrplWallet: string;
  xrplProvider: "gemwallet" | "crossmark" | "";
  onAddNetwork: () => Promise<void>;
  needsNetwork: boolean;
  error: string;
  onGoHome: () => void;
}) {
  return (
    <main className="landing-shell">
      <nav className="nav landing-nav">
        <div className="brand" onClick={onGoHome} style={{ cursor: "pointer" }} title="Go Home">
          <img src="/logo.jpg" alt="Settle Logo" className="brand-mark-img" />
          <span>settle</span>
        </div>
        <div className="landing-nav-right">
          <span className="network-pill">
            <span className="network-dot" /> Coston2 testnet
          </span>
          {role === "payer" && (
          <button
            className="xrpl-nav-btn landing-xrpl-btn"
            onClick={onConnectXrpl}
          >
            <span className="xrp-nav-mark">✕</span>{" "}
            {xrplWallet
              ? `${xrplProvider === "gemwallet" ? "GemWallet" : "Crossmark"} connected`
              : "Connect XRP wallet"}
          </button>
          )}
          <button
            className="wallet-btn landing-connect"
            onClick={needsNetwork ? onAddNetwork : onConnect}
          >
            <Wallet size={15} />{" "}
            {needsNetwork ? "Add Coston2 network" : "Connect wallet"}{" "}
            <ArrowRight size={14} />
          </button>
        </div>
      </nav>
      <section className="landing-hero">
        <div className="landing-copy">
          <div className="eyebrow">
            <span className="live-dot" /> CROSS-CHAIN SETTLEMENT RAIL
          </div>
          <h1>
            Move with certainty
            <br />
            <em>across chains.</em>
          </h1>
          <p>
            Escrow value on Flare. Pay in XRP. Release only when a cryptographic
            proof confirms the payment.
          </p>
          <button
            className="hero-cta"
            onClick={needsNetwork ? onAddNetwork : onConnect}
          >
            <Wallet size={16} />{" "}
            {needsNetwork ? "Add Coston2 network" : "Enter settle"}{" "}
            <ArrowRight size={17} />
          </button>
          {error && <div className="error landing-error">{error}</div>}
          <div className="proof-note">
            <ShieldCheck size={15} />
            <span>Payments verified by Flare Data Connector</span>
          </div>
        </div>
        <div
          className="settlement-art"
          aria-label="XRPL payment verified by Flare Data Connector and settled on Flare"
        >
          <div className="art-grid" />
          <div className="orb orb-one" />
          <div className="orb orb-two" />
          <div className="art-line line-one" />
          <div className="art-line line-two" />
          <div className="art-line line-three" />
          <div className="chain-node node-xrp">
            <div className="node-icon xrp-icon">✕</div>
            <div>
              <span>PAYMENT SOURCE</span>
              <strong>XRP Ledger</strong>
            </div>
          </div>
          <div className="chain-node node-fdc">
            <div className="node-icon fdc-icon">
              <Sparkles size={16} />
            </div>
            <div>
              <span>PROOF LAYER</span>
              <strong>FDC attestation</strong>
            </div>
          </div>
          <div className="chain-node node-flare">
            <div className="node-icon flare-icon">f</div>
            <div>
              <span>SETTLEMENT</span>
              <strong>Flare Coston2</strong>
            </div>
          </div>
          <div className="floating-badge badge-top">
            <span className="badge-pulse" /> Verified payment
          </div>
          <div className="floating-badge badge-bottom">
            <Zap size={13} /> instant release logic
          </div>
        </div>
      </section>
      <section className="landing-points">
        <div>
          <span className="point-icon">
            <LockKeyhole size={16} />
          </span>
          <div>
            <strong>Funds stay locked</strong>
            <p>Until the exact XRPL payment is proven.</p>
          </div>
        </div>
        <div>
          <span className="point-icon">
            <ShieldCheck size={16} />
          </span>
          <div>
            <strong>Proof, not promises</strong>
            <p>External payment data is verified on Flare.</p>
          </div>
        </div>
        <div>
          <span className="point-icon">
            <ArrowUpRight size={16} />
          </span>
          <div>
            <strong>One clean flow</strong>
            <p>Create, pay, verify, release.</p>
          </div>
        </div>
      </section>
      <footer>
        <span>settle protocol</span>
        <span>XRPL testnet · Coston2</span>
        <span>Secure cross-chain value movement</span>
      </footer>
    </main>
  );
}

function toPlainObject(val: any): any {
  if (val === null || val === undefined) return val;
  if (typeof val === "bigint" || typeof val === "string" || typeof val === "number" || typeof val === "boolean") return val;
  if (Array.isArray(val)) return val.map(toPlainObject);
  // Ethers Result objects have both named keys and numeric indices.
  // We need to keep only the named keys for struct encoding.
  const keys = Object.keys(val).filter(k => !/^\d+$/.test(k));
  if (keys.length === 0) {
    // Pure numeric-keyed object (positional tuple) — convert to array
    const numKeys = Object.keys(val).filter(k => /^\d+$/.test(k)).sort((a, b) => Number(a) - Number(b));
    return numKeys.map(k => toPlainObject(val[k]));
  }
  const res: any = {};
  for (const key of keys) {
    res[key] = toPlainObject(val[key]);
  }
  return res;
}

function abiDecode(type: string, data: string) {
  // Kept local so the browser never trusts decoded payment fields; the contract verifies the original proof.
  const decoded = AbiCoder.defaultAbiCoder().decode([type], data)[0];
  return toPlainObject(decoded);
}
