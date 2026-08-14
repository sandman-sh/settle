import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import { ethers } from 'ethers'
import { randomUUID } from 'node:crypto'
import { supabase, supabaseEnabled } from './supabase.js'

const RPC = process.env.COSTON2_RPC_URL || 'https://coston2-api.flare.network/ext/C/rpc'
const VERIFIER = 'https://fdc-verifiers-testnet.flare.network'
const DA = 'https://ctn2-data-availability.flare.network'
const API_KEY = process.env.VERIFIER_API_KEY || '00000000-0000-0000-0000-000000000000'
const provider = new ethers.JsonRpcProvider(RPC, 114)
const registry = new ethers.Contract('0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019', ['function getContractAddressByHash(bytes32) view returns (address)'], provider)
const systemsAbi = ['function firstVotingRoundStartTs() view returns (uint256)', 'function votingEpochDurationSeconds() view returns (uint256)']
const relayAbi = ['function isFinalized(uint256 protocolId,uint256 votingRoundId) view returns (bool)']
const feeAbi = ['function getRequestFee(bytes calldata data) view returns (uint256)']
const hubAbi = ['function requestAttestation(bytes calldata data) payable']
const verificationAbi = ['function fdcProtocolId() view returns (uint256)']

const keyOf = (name: string) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['string'], [name]))
const utf8Hex32 = (value: string) => '0x' + Buffer.from(value, 'utf8').toString('hex').padEnd(64, '0')
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

type ProofStage = 'queued' | 'preparing' | 'submitting' | 'waiting-round' | 'waiting-proof' | 'complete' | 'error'
type ProofJob = {
  jobId: string
  transactionId: string
  status: 'running' | 'complete' | 'error'
  stage: ProofStage
  progress: number
  proof?: any
  error?: string
}

type RoomStatus = 'funded' | 'payment-submitted' | 'proof-ready' | 'released'
type PaymentRoom = {
  roomId: string
  contractAddress: string
  escrowId: string
  beneficiaryFlare: string
  beneficiaryXrpl: string
  destination: string
  amount: string
  xrpDrops: string
  memo: string
  deadline: number
  status: RoomStatus
  transactionId?: string
  proof?: any
  flareTransactionId?: string
  createdAt: number
  updatedAt: number
}

function dbToRoom(row: any): PaymentRoom {
  return {
    roomId: row.room_id,
    contractAddress: row.contract_address,
    escrowId: row.escrow_id,
    beneficiaryFlare: row.beneficiary_flare,
    beneficiaryXrpl: row.beneficiary_xrpl,
    destination: row.destination,
    amount: row.amount,
    xrpDrops: row.xrp_drops,
    memo: row.memo,
    deadline: Number(row.deadline),
    status: row.status,
    transactionId: row.transaction_id || undefined,
    proof: row.proof || undefined,
    flareTransactionId: row.flare_transaction_id || undefined,
    createdAt: row.created_at ? new Date(row.created_at).getTime() : Date.now(),
    updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now(),
  }
}

const memoryRooms = new Map<string, PaymentRoom>()
const memoryProofJobs = new Map<string, ProofJob>()
const roomSubscribers = new Map<string, Set<express.Response>>()

function broadcastRoomUpdate(room: PaymentRoom) {
  const subscribers = roomSubscribers.get(room.roomId)
  if (!subscribers || subscribers.size === 0) return
  const payload = JSON.stringify(room)
  for (const res of subscribers) {
    try {
      res.write(`event: room_updated\ndata: ${payload}\n\n`)
    } catch {
      subscribers.delete(res)
    }
  }
}

function roomToRow(room: PaymentRoom) {
  return {
    room_id: room.roomId,
    contract_address: room.contractAddress,
    escrow_id: room.escrowId,
    beneficiary_flare: room.beneficiaryFlare,
    beneficiary_xrpl: room.beneficiaryXrpl,
    destination: room.destination,
    amount: room.amount,
    xrp_drops: room.xrpDrops,
    memo: room.memo,
    deadline: room.deadline,
    status: room.status,
    transaction_id: room.transactionId || null,
    proof: room.proof || null,
    flare_transaction_id: room.flareTransactionId || null,
    created_at: new Date(room.createdAt).toISOString(),
    updated_at: new Date(room.updatedAt).toISOString(),
  }
}

function jobToRow(job: ProofJob) {
  return {
    job_id: job.jobId,
    transaction_id: job.transactionId,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    proof: job.proof || null,
    error: job.error || null,
    updated_at: new Date().toISOString(),
  }
}

async function saveRoom(room: PaymentRoom) {
  let saved: PaymentRoom
  if (!supabaseEnabled || !supabase) {
    memoryRooms.set(room.roomId, room)
    saved = room
  } else {
    const { data, error } = await supabase.from('payment_rooms').upsert(roomToRow(room), { onConflict: 'room_id' }).select().single()
    if (error || !data) throw new Error(error?.message || 'Could not save payment room.')
    saved = dbToRoom(data)
  }
  broadcastRoomUpdate(saved)
  return saved
}

async function findRoom(roomId: string) {
  if (!supabaseEnabled || !supabase) return memoryRooms.get(roomId)
  const { data, error } = await supabase.from('payment_rooms').select('*').eq('room_id', roomId).maybeSingle()
  if (error) throw new Error(error.message)
  return data ? dbToRoom(data) : undefined
}

async function listRoomsForAddress(address: string) {
  if (!supabaseEnabled || !supabase) {
    const needle = address.toLowerCase()
    return [...memoryRooms.values()]
      .filter(room => [room.beneficiaryFlare, room.destination, room.beneficiaryXrpl].some(value => value.toLowerCase() === needle))
      .sort((a, b) => b.createdAt - a.createdAt)
  }
  const { data, error } = await supabase
    .from('payment_rooms')
    .select('*')
    .or(`beneficiary_flare.ilike.${address},destination.ilike.${address},beneficiary_xrpl.ilike.${address}`)
    .order('created_at', { ascending: false })
  if (error) throw new Error(error.message)
  return (data || []).map(dbToRoom)
}

async function saveProofJob(job: ProofJob) {
  if (!supabaseEnabled || !supabase) {
    memoryProofJobs.set(job.jobId, job)
    return job
  }
  const { data, error } = await supabase.from('proof_jobs').upsert(jobToRow(job), { onConflict: 'job_id' }).select().single()
  if (error || !data) throw new Error(error?.message || 'Could not save FDC proof job.')
  return data
}

async function updateProofJob(jobId: string, changes: Partial<ProofJob>) {
  if (!supabaseEnabled || !supabase) {
    const current = memoryProofJobs.get(jobId)
    if (current) memoryProofJobs.set(jobId, { ...current, ...changes })
    return
  }
  const row: Record<string, unknown> = {}
  if (changes.status !== undefined) row.status = changes.status
  if (changes.stage !== undefined) row.stage = changes.stage
  if (changes.progress !== undefined) row.progress = changes.progress
  if (changes.proof !== undefined) row.proof = changes.proof
  if (changes.error !== undefined) row.error = changes.error
  row.updated_at = new Date().toISOString()
  await supabase.from('proof_jobs').update(row).eq('job_id', jobId)
}

async function findProofJob(jobId: string) {
  if (!supabaseEnabled || !supabase) return memoryProofJobs.get(jobId)
  const { data, error } = await supabase.from('proof_jobs').select('*').eq('job_id', jobId).maybeSingle()
  if (error) throw new Error(error.message)
  return data ? {
    jobId: data.job_id,
    transactionId: data.transaction_id,
    status: data.status,
    stage: data.stage,
    progress: data.progress,
    proof: data.proof || undefined,
    error: data.error || undefined,
  } as ProofJob : undefined
}

async function prepare(transactionId: string) {
  const response = await fetch(`${VERIFIER}/verifier/xrp/Payment/prepareRequest`, {
    method: 'POST', headers: {'content-type': 'application/json', 'x-api-key': API_KEY},
    body: JSON.stringify({attestationType: utf8Hex32('Payment'), sourceId: utf8Hex32('testXRP'), requestBody: {transactionId, inUtxo: '0', utxo: '0'}})
  })
  const data = await response.json() as any
  if (!response.ok) throw new Error(data.message || `FDC verifier returned ${response.status}`)
  return data
}

async function requestProof(transactionId: string, onStage: (stage: ProofStage, progress: number) => void) {
  if (!process.env.PRIVATE_KEY) throw new Error('Server PRIVATE_KEY is not configured. It is required to pay the FDC request fee.')
  onStage('preparing', 10)
  const prepared = await prepare(transactionId)
  const requestBytes = prepared.abiEncodedRequest
  const feeAddress = await registry.getContractAddressByHash(keyOf('FdcRequestFeeConfigurations'))
  const hubAddress = await registry.getContractAddressByHash(keyOf('FdcHub'))
  const fee = new ethers.Contract(feeAddress, feeAbi, provider)
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider)
  const hub = new ethers.Contract(hubAddress, hubAbi, wallet)
  const requestFee = await fee.getRequestFee(requestBytes)
  onStage('submitting', 25)
  const requestTx = await hub.requestAttestation(requestBytes, {value: requestFee})
  const receipt = await requestTx.wait()
  const block = await provider.getBlock(receipt.blockNumber)
  if (!block) throw new Error('Could not read the request block.')
  const systemsAddress = await registry.getContractAddressByHash(keyOf('FlareSystemsManager'))
  const verificationAddress = await registry.getContractAddressByHash(keyOf('FdcVerification'))
  const systems = new ethers.Contract(systemsAddress, systemsAbi, provider)
  const verification = new ethers.Contract(verificationAddress, verificationAbi, provider)
  const [start, duration, protocolId] = await Promise.all([systems.firstVotingRoundStartTs(), systems.votingEpochDurationSeconds(), verification.fdcProtocolId()])
  const roundId = Math.floor((block.timestamp - Number(start)) / Number(duration))
  const relayAddress = await registry.getContractAddressByHash(keyOf('Relay'))
  const relay = new ethers.Contract(relayAddress, relayAbi, provider)
  onStage('waiting-round', 45)
  for (let i = 0; i < 30; i++) {
    if (await relay.isFinalized(protocolId, roundId)) break
    onStage('waiting-round', Math.min(78, 45 + Math.round((i / 30) * 33)))
    await sleep(10000)
  }
  if (!(await relay.isFinalized(protocolId, roundId))) throw new Error('The FDC voting round did not finalize within the service window.')
  const proofRequest = {votingRoundId: roundId, requestBytes}
  onStage('waiting-proof', 82)
  for (let i = 0; i < 20; i++) {
    const proofResponse = await fetch(`${DA}/api/v1/fdc/proof-by-request-round-raw`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(proofRequest)})
    const proof = await proofResponse.json() as any
    if (proof.response_hex) return { ...proof, votingRoundId: roundId, requestTx: requestTx.hash }
    onStage('waiting-proof', Math.min(98, 82 + Math.round((i / 20) * 16)))
    await sleep(10000)
  }
  throw new Error('The FDC data availability layer has not produced the proof yet.')
}

const app = express()
app.use(cors())
app.use(express.json({limit: '64kb'}))

app.get('/api/health', (_req, res) => res.json({
  ok: true,
  network: 'coston2',
  fdc: 'xrp-payment',
  database: supabaseEnabled ? 'supabase' : 'memory',
  persistenceReady: supabaseEnabled,
}))

app.post('/api/rooms', async (req, res) => {
  try {
    const body = req.body || {}
    const required = ['contractAddress', 'escrowId', 'beneficiaryFlare', 'beneficiaryXrpl', 'destination', 'amount', 'xrpDrops', 'memo', 'deadline']
    if (required.some(field => body[field] === undefined || body[field] === '')) return res.status(400).json({error: 'Missing payment room fields.'})
    const now = Date.now()
    const room: PaymentRoom = {
      roomId: randomUUID(),
      contractAddress: String(body.contractAddress),
      escrowId: String(body.escrowId),
      beneficiaryFlare: String(body.beneficiaryFlare),
      beneficiaryXrpl: String(body.beneficiaryXrpl),
      destination: String(body.destination),
      amount: String(body.amount),
      xrpDrops: String(body.xrpDrops),
      memo: String(body.memo).toUpperCase(),
      deadline: Number(body.deadline),
      status: 'funded',
      createdAt: now,
      updatedAt: now,
    }
    res.status(201).json(await saveRoom(room))
  } catch (error: any) {
    console.error('Payment room insert error:', error)
    res.status(500).json({ error: error.message || 'Could not save payment room.' })
  }
})

app.get('/api/rooms/user/:address', async (req, res) => {
  try {
    const address = String(req.params.address || '').trim()
    if (!address) return res.status(400).json({ error: 'Address parameter is required.' })
    res.json(await listRoomsForAddress(address))
  } catch (error: any) {
    console.error('Payment room query error:', error)
    res.status(500).json({ error: error.message || 'Could not load payment rooms.' })
  }
})

app.get('/api/rooms/:roomId/events', async (req, res) => {
  try {
    const roomId = String(req.params.roomId || '').trim()
    const room = await findRoom(roomId)
    if (!room) return res.status(404).json({ error: 'Payment room was not found or has expired.' })

    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders?.()

    if (!roomSubscribers.has(roomId)) {
      roomSubscribers.set(roomId, new Set())
    }
    const subscribers = roomSubscribers.get(roomId)!
    subscribers.add(res)

    // Immediately emit current state
    res.write(`event: room_updated\ndata: ${JSON.stringify(room)}\n\n`)

    const pingInterval = setInterval(() => {
      try {
        res.write(':ping\n\n')
      } catch {
        clearInterval(pingInterval)
      }
    }, 15000)

    req.on('close', () => {
      clearInterval(pingInterval)
      subscribers.delete(res)
      if (subscribers.size === 0) {
        roomSubscribers.delete(roomId)
      }
    })
  } catch (error: any) {
    if (!res.headersSent) {
      res.status(500).json({ error: error.message || 'Could not connect real-time stream.' })
    }
  }
})

app.get('/api/rooms/:roomId', async (req, res) => {
  try {
    const room = await findRoom(req.params.roomId)
    if (!room) return res.status(404).json({error: 'Payment room was not found or has expired.'})
    res.json(room)
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Could not load payment room.' })
  }
})

app.post('/api/rooms/:roomId/payment', async (req, res) => {
  try {
    const transactionId = String(req.body?.transactionId || '').trim().toUpperCase()
    if (!/^[A-F0-9]{64}$/.test(transactionId)) return res.status(400).json({error: 'A validated 64-character XRPL transaction ID is required.'})
    const room = await findRoom(req.params.roomId)
    if (!room) return res.status(404).json({error: 'Payment room was not found or has expired.'})
    room.transactionId = transactionId
    room.status = 'payment-submitted'
    room.updatedAt = Date.now()
    res.json(await saveRoom(room))
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Could not update payment room.' })
  }
})

app.post('/api/rooms/:roomId/proof', async (req, res) => {
  try {
    const transactionId = String(req.body?.transactionId || '').trim().toUpperCase()
    if (!/^[A-F0-9]{64}$/.test(transactionId) || !req.body?.proof) return res.status(400).json({error: 'A verified transaction ID and FDC proof are required.'})
    const room = await findRoom(req.params.roomId)
    if (!room) return res.status(404).json({error: 'Payment room was not found or has expired.'})
    room.transactionId = transactionId
    room.proof = req.body.proof
    room.status = 'proof-ready'
    room.updatedAt = Date.now()
    res.json(await saveRoom(room))
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Could not update payment room.' })
  }
})

app.post('/api/rooms/:roomId/released', async (req, res) => {
  try {
    const flareTransactionId = String(req.body?.transactionId || '')
    const room = await findRoom(req.params.roomId)
    if (!room) return res.status(404).json({error: 'Payment room was not found or has expired.'})
    room.status = 'released'
    room.flareTransactionId = flareTransactionId || undefined
    room.updatedAt = Date.now()
    res.json(await saveRoom(room))
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Could not update payment room.' })
  }
})

app.post('/api/fdc/proof', async (req, res) => {
  try {
    const transactionId = String(req.body?.transactionId || '').trim().toUpperCase()
    if (!/^[A-F0-9]{64}$/.test(transactionId)) return res.status(400).json({error: 'Enter a 64-character XRPL testnet transaction hash.'})
    const jobId = randomUUID()

    await saveProofJob({jobId, transactionId, status: 'running', stage: 'queued', progress: 0})

    void requestProof(transactionId, (stage, progress) => {
      void updateProofJob(jobId, {stage, progress})
    }).then(proof => {
      void updateProofJob(jobId, {status: 'complete', stage: 'complete', progress: 100, proof})
    }).catch(error => {
      void updateProofJob(jobId, {status: 'error', stage: 'error', error: error?.message || 'FDC request failed.'})
      console.error(error)
    })
    res.status(202).json({jobId, status: 'running', stage: 'queued', progress: 0})
  } catch (error: any) {
    console.error(error)
    res.status(502).json({error: error.message || 'FDC request failed.'})
  }
})

app.get('/api/fdc/proof/:jobId', async (req, res) => {
  try {
    const job = await findProofJob(req.params.jobId)
    if (!job) return res.status(404).json({error: 'FDC proof job was not found or has expired.'})
    if (job.status === 'complete') return res.json({jobId: job.jobId, status: job.status, stage: job.stage, progress: job.progress, proof: job.proof})
    res.json({jobId: job.jobId, status: job.status, stage: job.stage, progress: job.progress, error: job.error})
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Could not load FDC proof job.' })
  }
})

export default app

if (!process.env.VERCEL) {
  app.listen(Number(process.env.PORT || 8787), () => console.log(`settle API listening on http://localhost:${process.env.PORT || 8787} (${supabaseEnabled ? 'Supabase persistence' : 'memory persistence; add SUPABASE_SERVICE_ROLE_KEY and run supabase/schema.sql'})`))
}
