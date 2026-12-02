// Aave V3 Pool and Oracle addresses from Aave's official address book:
// https://github.com/bgd-labs/aave-address-book (src/AaveV3<Chain>.sol, constants POOL and ORACLE)
// Multicall3 is deployed at the same address on every chain here.
// RPCs: keyless, and tested to accept requests from a browser (CORS). Tried in order.
// Each chain has a primary public RPC plus fallbacks; all are free and keyless.
// Morpho Blue core contract per chain: checked on-chain against Morpho's API (idToMarketParams matches).

export const CHAINS = [
  {
    id: 'ethereum',
    chainId: 1,
    morpho: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
    name: 'Ethereum',
    pool: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2',
    oracle: '0x54586bE62E3c3580375aE3723C145253060Ca0C2',
    rpcs: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://rpc.mevblocker.io'],
    app: 'https://app.aave.com/dashboard/?marketName=proto_mainnet_v3',
  },
  {
    id: 'arbitrum',
    chainId: 42161,
    morpho: '0x6c247b1F6182318877311737BaC0844bAa518F5e',
    name: 'Arbitrum',
    pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
    oracle: '0xb56c2F0B653B2e0b10C9b928C8580Ac5Df02C7C7',
    rpcs: ['https://arbitrum-one-rpc.publicnode.com', 'https://arbitrum.drpc.org', 'https://arb1.arbitrum.io/rpc'],
    app: 'https://app.aave.com/dashboard/?marketName=proto_arbitrum_v3',
  },
  {
    id: 'base',
    chainId: 8453,
    morpho: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
    name: 'Base',
    pool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
    oracle: '0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156',
    rpcs: ['https://base-rpc.publicnode.com', 'https://base.drpc.org', 'https://mainnet.base.org'],
    app: 'https://app.aave.com/dashboard/?marketName=proto_base_v3',
  },
  {
    id: 'optimism',
    chainId: 10,
    morpho: '0xce95AfbB8EA029495c66020883F87aaE8864AF92',
    name: 'Optimism',
    pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
    oracle: '0xD81eb3728a631871a7eBBaD631b5f424909f0c77',
    rpcs: ['https://optimism-rpc.publicnode.com', 'https://optimism.drpc.org', 'https://mainnet.optimism.io'],
    app: 'https://app.aave.com/dashboard/?marketName=proto_optimism_v3',
  },
  {
    id: 'polygon',
    chainId: 137,
    morpho: '0x1bF0c2541F820E775182832f06c0B7Fc27A25f67',
    name: 'Polygon',
    pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
    oracle: '0xb023e699F5a33916Ea823A16485e259257cA8Bd1',
    rpcs: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org', 'https://1rpc.io/matic'],
    app: 'https://app.aave.com/dashboard/?marketName=proto_polygon_v3',
  },
];

// SparkLend (an Aave V3 fork) on Ethereum, from Spark's official registry:
// https://github.com/sparkdotfi/spark-address-registry (src/SparkLend.sol, constants POOL and AAVE_ORACLE)
// Checked on-chain: PoolAddressesProvider 0x02C3eA4e34C0cBd694D2adFa2c690EECbC1793eE returns both.
export const SPARK = {
  pool: '0xC13e21B648A5Ee794902342038FF3aDAB66BE987',
  oracle: '0x8105f69D9C41644c6A0803fDA7D03Aa70996cFD9',
  app: 'https://app.spark.fi/my-portfolio',
};

/**
 * Aave-style markets Veynt reads with getUserAccountData. Aave market ids equal chain ids,
 * so alert history from earlier versions carries over.
 */
export function aaveStyleMarkets(settings = {}) {
  const enabled = CHAINS.filter((c) => settings.chainsEnabled?.[c.id] !== false);
  const out = enabled.map((c) => ({ id: c.id, chain: c, protocol: 'Aave V3', pool: c.pool, oracle: c.oracle, app: c.app }));
  const eth = enabled.find((c) => c.id === 'ethereum');
  if (eth && settings.sparkEnabled !== false) out.push({ id: 'spark', chain: eth, protocol: 'Spark', ...SPARK });
  return out;
}

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

export const chainById = (id) => CHAINS.find((c) => c.id === id);
export const chainByNumber = (n) => CHAINS.find((c) => c.chainId === Number(n));
