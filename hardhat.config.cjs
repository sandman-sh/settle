require('dotenv/config')
require('@nomicfoundation/hardhat-ethers')

module.exports = {
  solidity: '0.8.25',
  networks: {
    coston2: {
      url: process.env.COSTON2_RPC_URL || 'https://coston2-api.flare.network/ext/C/rpc',
      chainId: 114,
      accounts: process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : []
    }
  }
}
