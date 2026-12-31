// EVM -> Stellar USDC funding flow. Works in Node (viem clients from a private key)
// and in the browser (viem clients over window.ethereum).
import { xdr } from '@stellar/stellar-sdk';
import { parseAbi } from 'viem';
import {
  EVM_CHAINS, EVM_TOKEN_MESSENGER_V2, FORWARDER, STELLAR_DOMAIN,
  forwarderBytes32, hookData, usdcUnits, waitForAttestation,
} from './cctp.mjs';

const usdcAbi = parseAbi(['function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const tmAbi = parseAbi([
  'function depositForBurnWithHook(uint256 amount,uint32 destinationDomain,bytes32 mintRecipient,address burnToken,bytes32 destinationCaller,uint256 maxFee,uint32 minFinalityThreshold,bytes hookData)',
]);

/**
 * @param {object} o
 * @param {string} o.chainName      key of EVM_CHAINS
 * @param {string} o.amount         USDC, e.g. "5.25"
 * @param {object} o.pub            viem public client for the source chain
 * @param {object} o.wallet         viem wallet client (account attached) for the source chain
 * @param {object} o.stellar        OrbitClient (fee payer funds the mint transaction)
 * @param {(msg:string)=>void} [o.log]
 */
export async function bridgeUsdc({ chainName, amount, pub, wallet, stellar, maxFee = 500n, log = () => {} }) {
  const chain = EVM_CHAINS[chainName];
  if (!chain) throw new Error(`unknown chain; choose one of ${Object.keys(EVM_CHAINS).join(', ')}`);
  const units = usdcUnits(amount);
  const me = wallet.account.address;

  const bal = await pub.readContract({ address: chain.usdc, abi: usdcAbi, functionName: 'balanceOf', args: [me] });
  if (bal < units) throw new Error(`EVM USDC balance is ${bal} (6 decimals), below ${units}. Test USDC: faucet.circle.com`);

  log(`Approve ${amount} USDC on ${chainName}`);
  const ap = await wallet.writeContract({ address: chain.usdc, abi: usdcAbi, functionName: 'approve', args: [EVM_TOKEN_MESSENGER_V2, units] });
  await pub.waitForTransactionReceipt({ hash: ap });

  log(`Burn on ${chainName}, destination ${stellar.accountId}`);
  // mintRecipient and destinationCaller must BOTH be the forwarder, or funds get stuck.
  const fwd = forwarderBytes32();
  const burn = await wallet.writeContract({
    address: EVM_TOKEN_MESSENGER_V2, abi: tmAbi, functionName: 'depositForBurnWithHook',
    args: [units, STELLAR_DOMAIN, fwd, chain.usdc, fwd, maxFee, 2000, hookData(stellar.accountId)],
  });
  await pub.waitForTransactionReceipt({ hash: burn });
  log(`Burn confirmed ${burn}`);

  log('Waiting for Circle attestation (can take minutes)');
  const { message, attestation } = await waitForAttestation(chain.domain, burn, { onTick: (s) => log(`Attestation: ${s}`) });

  log('Minting on Stellar via CctpForwarder');
  const res = await stellar.sendPlain(FORWARDER, 'mint_and_forward', [
    xdr.ScVal.scvBytes(Buffer.from(message)), xdr.ScVal.scvBytes(Buffer.from(attestation)),
  ]);
  log(`Minted on Stellar ${res.hash}`);
  return { burn, stellarHash: res.hash };
}
