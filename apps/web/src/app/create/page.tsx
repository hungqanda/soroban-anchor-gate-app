"use client";

import React, { useCallback, useEffect, useState } from "react";
import { getAddress, getNetworkDetails, isConnected, requestAccess, signTransaction } from "@stellar/freighter-api";
import { Address, Contract, StrKey, rpc, scValToNative } from "@stellar/stellar-sdk";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { EscrowWizard } from "@/components/wizard/EscrowWizard";
import { DesktopNav, MobileNav } from "@/components/MobileNav";
import { SorobanAnchorLogo } from "@/components/Logo";
import { useTokenBalance } from "@/hooks/useTokenBalance";
import { getAppConfig } from "@/lib/config";
import { hashRoutingInfo } from "@/lib/crypto";
import {
  buildEscrowContractCall,
  buildInitialTransaction,
  pollTransactionConfirmation,
  simulateAndPrepareTransaction,
  submitSignedTransaction,
  validateEscrowForm,
  verifyWalletNetwork,
} from "@/lib/transaction";
import type { WizardState } from "@/lib/wizard";

const config = getAppConfig();
const TOKENS = [
  { label: "Native SAC (XLM)", address: config.nativeSacTokenAddress },
  { label: "USDC SAC", address: "CBIHLECKLMXYK6FPHSGGVYF6AHNFRHR3T5EIFIS3PFQDFKDQWNR25PHT" },
];
const INCLUSION_FEE_STROOPS = 100_000n;

export default function CreateEscrowPage() {
  const [wallet, setWallet] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const balanceState = useTokenBalance({
    account: wallet || null,
    requiredXlmFeeStroops: INCLUSION_FEE_STROOPS,
  });

  useEffect(() => {
    isConnected()
      .then((c) => (c?.isConnected ? getAddress() : null))
      .then((a) => a?.address && setWallet(a.address))
      .catch(() => undefined);
  }, []);

  const connect = async () => {
    try {
      const conn = await isConnected();
      if (!conn?.isConnected) {
        setMessage("Freighter wallet extension not found. Please install Freighter from freighter.app.");
        return;
      }
      const access = await requestAccess();
      if (access?.error) {
        setMessage(`Wallet connection failed: ${access.error.message || String(access.error)}`);
        return;
      }
      const addr = access?.address ? { address: access.address } : await getAddress();
      if (!addr?.address) {
        setMessage("Wallet connection failed: no address returned from Freighter.");
        return;
      }
      setWallet(addr.address);
      setMessage(null);
    } catch (e) {
      setMessage(`Wallet connection failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const fetchBalance = useCallback(
    async (token: string) => {
      if (!wallet || !StrKey.isValidContract(token)) return null;
      const server = new rpc.Server(config.rpcUrl);
      const op = new Contract(token).call("balance", new Address(wallet).toScVal());
      const tx = await buildInitialTransaction(server, wallet, op, config.networkPassphrase);
      const sim = await server.simulateTransaction(tx);
      if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) return null;
      return BigInt(scValToNative(sim.result.retval));
    },
    [wallet]
  );

  const prepare = async (s: WizardState) => {
    if (!wallet) {
      throw new Error("Connect Freighter wallet before preparing an escrow transaction.");
    }
    const validated = validateEscrowForm({
      payer: wallet,
      beneficiary: s.beneficiary,
      token: s.token,
      amount: s.amount,
      lockDurationDays: s.lockDurationDays,
      routingInfo: s.routingInfo,
    });
    const hash = await hashRoutingInfo(validated.routingInfo);
    const server = new rpc.Server(config.rpcUrl);
    const tx = await buildInitialTransaction(
      server,
      wallet,
      buildEscrowContractCall(config.contractId, validated, hash),
      config.networkPassphrase
    );
    return { server, ...(await simulateAndPrepareTransaction(server, tx)) };
  };

  const simulate = async (s: WizardState) => {
    const { simulation } = await prepare(s);
    const fee = "minResourceFee" in simulation ? simulation.minResourceFee : "unknown";
    return `Simulation OK. Estimated resource fee: ${fee} stroops.`;
  };

  const submit = async (s: WizardState) => {
    if (!wallet) {
      setMessage("Escrow creation failed: Freighter wallet is not connected.");
      return;
    }
    if (!balanceState.canSubmit) {
      setMessage(balanceState.alert || "Escrow creation failed: unable to verify sufficient wallet balance.");
      return;
    }
    setBusy(true);
    try {
      verifyWalletNetwork(await getNetworkDetails(), config.networkPassphrase);
      setMessage("Simulating transaction…");
      const { server, preparedTx } = await prepare(s);
      setMessage("Awaiting signature in Freighter…");
      const signed = await signTransaction(preparedTx.toXDR(), { networkPassphrase: config.networkPassphrase });
      if (signed && typeof signed === "object" && "error" in signed && signed.error) {
        const errObj = signed.error as { message?: string };
        throw new Error(errObj.message || String(signed.error));
      }
      const xdrStr = typeof signed === "string" ? signed : (signed as { signedTxXdr?: string }).signedTxXdr;
      if (!xdrStr) throw new Error("Freighter did not return a signed transaction");
      setMessage("Submitting…");
      const hash = await submitSignedTransaction(server, xdrStr, config.networkPassphrase);
      const conf = await pollTransactionConfirmation(server, hash);
      balanceState.refresh();
      setMessage(`Escrow confirmed in ledger ${conf.ledger}. Tx ${hash.slice(0, 10)}…`);
    } catch (e) {
      setMessage(`Escrow creation failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <header className="border-b border-border/80 bg-card/60 backdrop-blur-md sticky top-0 z-50">
        <div className="max-w-3xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <MobileNav brand={<SorobanAnchorLogo size={32} />} />
            <SorobanAnchorLogo size={36} showSubtitle={false} />
          </div>
          <DesktopNav />
        </div>
      </header>
      <main id="main-content" tabIndex={-1} className="max-w-3xl mx-auto px-4 sm:px-6 py-8 w-full flex-1">
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between gap-3">
              <div>
                <h1 className="text-lg font-semibold leading-none tracking-tight text-foreground">Create Escrow</h1>
                <CardDescription>Four guided steps to lock funds with an anchor routing commitment.</CardDescription>
              </div>
              {!wallet && <Button type="button" onClick={connect}>Connect Freighter</Button>}
            </div>
          </CardHeader>
          <CardContent>
            <EscrowWizard
              walletAddress={wallet}
              tokens={TOKENS}
              fetchBalance={fetchBalance}
              simulate={simulate}
              onSubmit={submit}
              busy={busy}
              statusMessage={message}
              balanceAlert={balanceState.alert}
              balanceOk={!wallet || balanceState.canSubmit}
            />
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
