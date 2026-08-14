const hre = require('hardhat')

async function main() {
  const factory = await hre.ethers.getContractFactory('XrpEscrow')
  const escrow = await factory.deploy()
  await escrow.waitForDeployment()
  console.log(`XrpEscrow deployed: ${await escrow.getAddress()}`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
