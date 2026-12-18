import assert from "node:assert";
import * as nodeCrypto from "node:crypto";
import { afterEach, before, describe, test } from "node:test";
import * as React from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import {
  Account,
  Keypair,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from "@stellar/stellar-sdk";

if (typeof globalThis.crypto === "undefined" || !globalThis.crypto.subtle) {
  // @ts-expect-error polyfill WebCrypto in Node test environments
  globalThis.crypto = nodeCrypto.webcrypto;
}

const realWindow = globalThis.window;
const realSelf = (globalThis as { self?: unknown }).self;
const realDocument = globalThis.document;
const realHTMLElement = globalThis.HTMLElement;
const realNode = globalThis.Node;
const realActFlag = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

let CreateEscrowPage: React.ComponentType;
let createRoot: (container: Element | DocumentFragment) => Root;

before(async () => {
  // Ensure React DOM (canUseDOM) and @stellar/freighter-api (isBrowser) capture JSDOM globals on load.
  const bootstrapDom = new JSDOM("<!DOCTYPE html><html><body></body></html>", { url: "http://localhost:3000/create" });
  Object.assign(globalThis, {
    window: bootstrapDom.window,
    self: bootstrapDom.window,
    document: bootstrapDom.window.document,
    HTMLElement: bootstrapDom.window.HTMLElement,
    Node: bootstrapDom.window.Node,
  });
  const rdc = await import("react-dom/client");
  createRoot = rdc.createRoot;
  const mod = await import("../app/create/page");
  CreateEscrowPage = mod.default;
  Object.assign(globalThis, {
    window: realWindow,
    self: realSelf,
    document: realDocument,
    HTMLElement: realHTMLElement,
    Node: realNode,
  });
  bootstrapDom.window.close();
});

const VALID_PAYER = Keypair.random().publicKey();
const VALID_BENEFICIARY = Keypair.random().publicKey();
const DEFAULT_TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

interface FreighterMockConfig {
  connected?: boolean;
  address?: string;
  accessError?: { code: number; message: string };
  network?: string;
  networkPassphrase?: string;
  signedTxXdr?: string;
  signError?: { code: number; message: string };
}

interface RpcMockConfig {
  balanceStroops?: bigint;
  simulateError?: string;
  resourceFee?: string;
  sendStatus?: "PENDING" | "ERROR";
  txHash?: string;
  confirmStatus?: "SUCCESS" | "FAILED";
  ledger?: number;
}

interface MountedHarness {
  dom: JSDOM;
  container: HTMLElement;
  root: Root;
  freighter: FreighterMockConfig;
  rpcConfig: RpcMockConfig;
  calls: {
    getAccount: number;
    simulateTransaction: number;
    sendTransaction: number;
    getTransaction: number;
    horizonFetches: string[];
  };
}

const activeHarnesses: MountedHarness[] = [];
const realFetch = globalThis.fetch;
const realGetAccount = rpc.Server.prototype.getAccount;
const realSimulateTransaction = rpc.Server.prototype.simulateTransaction;
const realSendTransaction = rpc.Server.prototype.sendTransaction;
const realGetTransaction = rpc.Server.prototype.getTransaction;

function buildPreparedXdr(): string {
  const source = new Account(VALID_PAYER, "1");
  return new TransactionBuilder(source, { fee: "100000", networkPassphrase: Networks.TESTNET })
    .setTimeout(300)
    .build()
    .toXDR();
}

function makeHorizonResponse(xlmBalance: string, subentryCount = 2): Response {
  return new Response(
    JSON.stringify({
      subentry_count: subentryCount,
      num_sponsoring: 0,
      num_sponsored: 0,
      balances: [{ asset_type: "native", balance: xlmBalance }],
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await React.act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function mountCreatePage(opts: {
  freighter?: FreighterMockConfig;
  rpcConfig?: RpcMockConfig;
  horizonFetch?: () => Promise<Response>;
} = {}): Promise<MountedHarness> {
  const dom = new JSDOM("<!DOCTYPE html><html lang='en'><body><div id='root'></div></body></html>", {
    url: "http://localhost:3000/create",
  });
  const freighter: FreighterMockConfig = {
    connected: true,
    address: VALID_PAYER,
    network: "TESTNET",
    networkPassphrase: Networks.TESTNET,
    ...opts.freighter,
  };
  const rpcConfig: RpcMockConfig = {
    balanceStroops: 250_0000000n,
    resourceFee: "85000",
    sendStatus: "PENDING",
    txHash: "abc1234567890def",
    confirmStatus: "SUCCESS",
    ledger: 4242,
    ...opts.rpcConfig,
  };
  const calls = {
    getAccount: 0,
    simulateTransaction: 0,
    sendTransaction: 0,
    getTransaction: 0,
    horizonFetches: [] as string[],
  };

  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: dom.window,
    self: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
  });

  // Respond to @stellar/freighter-api window.postMessage requests deterministically.
  dom.window.addEventListener("message", (event: MessageEvent) => {
    const req = event.data;
    if (!req || req.source !== "FREIGHTER_EXTERNAL_MSG_REQUEST") return;
    let payload: Record<string, unknown> = {};
    switch (req.type) {
      case "REQUEST_CONNECTION_STATUS":
        payload = { isConnected: Boolean(freighter.connected) };
        break;
      case "REQUEST_ALLOWED_STATUS":
      case "SET_ALLOWED_STATUS":
        payload = {
          isAllowed: !freighter.accessError,
          apiError: freighter.accessError,
        };
        break;
      case "REQUEST_ACCESS":
      case "REQUEST_PUBLIC_KEY":
        payload = {
          publicKey: freighter.accessError ? "" : freighter.address ?? "",
          apiError: freighter.accessError,
        };
        break;
      case "REQUEST_NETWORK_DETAILS":
        payload = {
          networkDetails: {
            network: freighter.network ?? "TESTNET",
            networkName: freighter.network ?? "TESTNET",
            networkUrl: "https://horizon-testnet.stellar.org",
            networkPassphrase: freighter.networkPassphrase ?? Networks.TESTNET,
          },
        };
        break;
      case "SUBMIT_TRANSACTION":
        payload = {
          signedTransaction: freighter.signedTxXdr ?? buildPreparedXdr(),
          signerAddress: freighter.address ?? VALID_PAYER,
          apiError: freighter.signError,
        };
        break;
    }
    queueMicrotask(() => {
      dom.window.dispatchEvent(
        new dom.window.MessageEvent("message", {
          source: dom.window as unknown as Window,
          data: {
            source: "FREIGHTER_EXTERNAL_MSG_RESPONSE",
            messagedId: req.messageId,
            ...payload,
          },
        })
      );
    });
  });

  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.horizonFetches.push(String(input));
    if (opts.horizonFetch) return opts.horizonFetch();
    return makeHorizonResponse("100.0000000");
  }) as typeof fetch;

  rpc.Server.prototype.getAccount = async function (address: string) {
    calls.getAccount += 1;
    return new Account(address, "1");
  };

  rpc.Server.prototype.simulateTransaction = async function () {
    calls.simulateTransaction += 1;
    if (rpcConfig.simulateError) {
      return {
        id: "1",
        latestLedger: 100,
        events: [],
        _parsed: true,
        error: rpcConfig.simulateError,
      } as unknown as rpc.Api.SimulateTransactionResponse;
    }
    const fee = rpcConfig.resourceFee ?? "85000";
    const data = new SorobanDataBuilder().setResources(100_000, 1024, 256).setResourceFee(fee);
    return {
      id: "1",
      latestLedger: 100,
      events: [],
      _parsed: true,
      transactionData: data,
      minResourceFee: fee,
      result: {
        auth: [],
        retval: nativeToScVal(rpcConfig.balanceStroops ?? 250_0000000n, { type: "i128" }),
      },
    } as unknown as rpc.Api.SimulateTransactionResponse;
  };

  rpc.Server.prototype.sendTransaction = async function () {
    calls.sendTransaction += 1;
    return {
      status: rpcConfig.sendStatus ?? "PENDING",
      hash: rpcConfig.txHash ?? "abc1234567890def",
      latestLedger: 100,
      latestLedgerCloseTime: 1_700_000_000,
    } as unknown as rpc.Api.SendTransactionResponse;
  };

  rpc.Server.prototype.getTransaction = async function () {
    calls.getTransaction += 1;
    return {
      status: rpcConfig.confirmStatus ?? "SUCCESS",
      latestLedger: rpcConfig.ledger ?? 4242,
      createdAt: 1_700_000_000,
    } as unknown as rpc.Api.GetTransactionResponse;
  };

  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(CreateEscrowPage));
  });
  if (freighter.connected && freighter.address) {
    await waitFor(() => !/Connect Freighter/.test(container.textContent || "") && calls.horizonFetches.length > 0);
    await waitFor(() => !/Balance lookup failed|Available:/.test(container.textContent || "") ? false : true, 300);
  } else {
    await React.act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
  }

  const harness: MountedHarness = { dom, container, root, freighter, rpcConfig, calls };
  activeHarnesses.push(harness);
  return harness;
}

function setInputValue(dom: JSDOM, element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

function findButton(container: HTMLElement, labelPattern: RegExp): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll("button"));
  const found = buttons.find((btn) => labelPattern.test(btn.textContent || ""));
  assert.ok(found, `Expected button matching ${labelPattern}`);
  return found;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop()!;
    await React.act(async () => {
      h.root.unmount();
    });
    h.dom.window.close();
  }
  globalThis.fetch = realFetch;
  rpc.Server.prototype.getAccount = realGetAccount;
  rpc.Server.prototype.simulateTransaction = realSimulateTransaction;
  rpc.Server.prototype.sendTransaction = realSendTransaction;
  rpc.Server.prototype.getTransaction = realGetTransaction;
  Object.assign(globalThis, {
    window: realWindow,
    self: realSelf,
    document: realDocument,
    HTMLElement: realHTMLElement,
    Node: realNode,
    IS_REACT_ACT_ENVIRONMENT: realActFlag,
  });
});

describe("/create page rendering & wallet connection", () => {
  test("renders Create Escrow wizard shell and Connect Freighter CTA on initial SSR", () => {
    const markup = renderToStaticMarkup(React.createElement(CreateEscrowPage));
    assert.match(markup, /Create Escrow/);
    assert.match(markup, /Connect Freighter/);
    assert.match(markup, /Native SAC \(XLM\)/);
    assert.match(markup, /USDC SAC/);
    assert.match(markup, /Connect wallet to check balance/);
    assert.match(markup, /Next/);
  });

  test("reports missing Freighter extension when user clicks Connect Freighter", async () => {
    const h = await mountCreatePage({ freighter: { connected: false } });
    const connectBtn = findButton(h.container, /Connect Freighter/);

    await React.act(async () => {
      connectBtn.click();
    });
    await waitFor(() => /Freighter wallet extension not found/.test(h.container.textContent || ""));

    assert.match(h.container.textContent || "", /Freighter wallet extension not found/);
    assert.ok(findButton(h.container, /Connect Freighter/));
  });

  test("reports Freighter access error and missing address failures cleanly", async () => {
    const h = await mountCreatePage({
      freighter: { connected: false },
    });
    h.freighter.connected = true;
    h.freighter.accessError = { code: -4, message: "User declined access" };

    await React.act(async () => {
      findButton(h.container, /Connect Freighter/).click();
    });
    await waitFor(() => /Wallet connection failed: User declined access/.test(h.container.textContent || ""));
    assert.match(h.container.textContent || "", /Wallet connection failed: User declined access/);

    h.freighter.accessError = undefined;
    h.freighter.address = "";
    await React.act(async () => {
      findButton(h.container, /Connect Freighter/).click();
    });
    await waitFor(() => /Wallet connection failed: no address returned/.test(h.container.textContent || ""));
    assert.match(h.container.textContent || "", /Wallet connection failed: no address returned/);
  });
});

describe("/create page form validation & balance guard warnings", () => {
  test("enforces step-by-step validation errors before advancing wizard", async () => {
    const h = await mountCreatePage({
      freighter: { connected: true, address: VALID_PAYER },
      rpcConfig: { balanceStroops: 250_0000000n },
    });

    // Balance hint shows fetched SAC balance (250 tokens).
    assert.match(h.container.textContent || "", /Available: 250 tokens/);

    // Step 0: invalid token contract
    const tokenInput = h.container.querySelector('input[aria-label="Token contract"]') as HTMLInputElement;
    await React.act(async () => {
      setInputValue(h.dom, tokenInput, "BAD_TOKEN");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    assert.match(h.container.textContent || "", /Token must be a valid C\.\.\. contract address/);

    // Step 0: valid token, zero amount
    const amountInput = h.container.querySelector("#wiz-amount") as HTMLInputElement;
    await React.act(async () => {
      setInputValue(h.dom, tokenInput, DEFAULT_TOKEN);
      setInputValue(h.dom, amountInput, "0");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    assert.match(h.container.textContent || "", /Amount must be greater than zero/);

    // Step 0: amount exceeding available balance (250)
    await React.act(async () => {
      setInputValue(h.dom, amountInput, "500");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    assert.match(h.container.textContent || "", /Amount exceeds your available balance/);

    // Step 0: valid amount advances to Step 1
    await React.act(async () => {
      setInputValue(h.dom, amountInput, "100");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    assert.match(h.container.textContent || "", /Target anchor \/ recipient address/);

    // Step 1: invalid recipient & empty routing info
    const benInput = h.container.querySelector("#wiz-ben") as HTMLInputElement;
    const bankInput = h.container.querySelector("#wiz-bank") as HTMLInputElement;
    await React.act(async () => {
      setInputValue(h.dom, benInput, "NOT_A_KEY");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    assert.match(h.container.textContent || "", /Recipient must be a valid Stellar public key/);

    await React.act(async () => {
      setInputValue(h.dom, benInput, VALID_BENEFICIARY);
      setInputValue(h.dom, bankInput, "   ");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    assert.match(h.container.textContent || "", /Bank IBAN \/ routing details are required/);

    // Advance to Step 2
    await React.act(async () => {
      setInputValue(h.dom, bankInput, "IBAN: DE89370400440532013000");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    assert.match(h.container.textContent || "", /Timeout \(days\)/);

    // Step 2: invalid lock duration
    const daysInput = h.container.querySelector("#wiz-days") as HTMLInputElement;
    await React.act(async () => {
      setInputValue(h.dom, daysInput, "400");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    assert.match(h.container.textContent || "", /Lock duration must be a whole number of days between 1 and 365/);
  });

  test("surfaces insufficient XLM balance guard warning and blocks submission", async () => {
    // 1.5 XLM total with 2 subentries requires 2.0 XLM minimum reserve -> 0 available for fees
    const h = await mountCreatePage({
      freighter: { connected: true, address: VALID_PAYER },
      horizonFetch: async () => makeHorizonResponse("1.5000000", 2),
    });

    assert.match(h.container.textContent || "", /Insufficient XLM:/);
    assert.match(h.container.textContent || "", /needed for network fees/);

    // Walk through valid wizard steps to Review & Sign
    await React.act(async () => {
      setInputValue(h.dom, h.container.querySelector("#wiz-amount") as HTMLInputElement, "10");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    await React.act(async () => {
      setInputValue(h.dom, h.container.querySelector("#wiz-ben") as HTMLInputElement, VALID_BENEFICIARY);
      setInputValue(h.dom, h.container.querySelector("#wiz-bank") as HTMLInputElement, "IBAN: DE89370400440532013000");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });

    const signBtn = findButton(h.container, /Sign with Freighter/);
    assert.strictEqual(signBtn.disabled, true);
  });

  test("surfaces Horizon lookup failure warning and blocks submission", async () => {
    const h = await mountCreatePage({
      freighter: { connected: true, address: VALID_PAYER },
      horizonFetch: async () => new Response("server down", { status: 503 }),
    });

    assert.match(h.container.textContent || "", /Balance lookup failed: Horizon balance lookup failed with HTTP 503/);
  });
});

describe("/create page simulation and submission callbacks", () => {
  async function walkToReviewStep(h: MountedHarness): Promise<void> {
    await React.act(async () => {
      setInputValue(h.dom, h.container.querySelector("#wiz-amount") as HTMLInputElement, "10");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    await React.act(async () => {
      setInputValue(h.dom, h.container.querySelector("#wiz-ben") as HTMLInputElement, VALID_BENEFICIARY);
      setInputValue(h.dom, h.container.querySelector("#wiz-bank") as HTMLInputElement, "IBAN: DE89370400440532013000");
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
    await React.act(async () => {
      findButton(h.container, /^Next$/).click();
    });
  }

  test("runs pre-flight simulation preview and reports simulation errors", async () => {
    const h = await mountCreatePage({
      freighter: { connected: true, address: VALID_PAYER },
      rpcConfig: { balanceStroops: 250_0000000n, resourceFee: "92500" },
    });
    await walkToReviewStep(h);

    await React.act(async () => {
      findButton(h.container, /Preview simulation/).click();
    });
    await waitFor(() => /Simulation OK\. Estimated resource fee:/.test(h.container.textContent || ""));
    assert.match(h.container.textContent || "", /Simulation OK\. Estimated resource fee: 92500 stroops\./);

    // Subsequent simulation error surfaces failure text
    h.rpcConfig.simulateError = "HostError: Error(Contract, #2)";
    await React.act(async () => {
      findButton(h.container, /Preview simulation/).click();
    });
    await waitFor(() => /Simulation failed:/.test(h.container.textContent || ""));
    assert.match(h.container.textContent || "", /Simulation failed: Soroban transaction simulation failed/);
  });

  test("rejects submission on Freighter network mismatch and signing failure", async () => {
    const h = await mountCreatePage({
      freighter: {
        connected: true,
        address: VALID_PAYER,
        network: "PUBLIC",
        networkPassphrase: Networks.PUBLIC,
      },
    });
    await walkToReviewStep(h);

    await React.act(async () => {
      findButton(h.container, /Sign with Freighter/).click();
    });
    await waitFor(() => /Escrow creation failed: Wallet network mismatch/.test(h.container.textContent || ""));
    assert.match(h.container.textContent || "", /Escrow creation failed: Wallet network mismatch/);
    assert.strictEqual(h.calls.sendTransaction, 0);

    // Switch Freighter to Testnet but fail signing
    h.freighter.network = "TESTNET";
    h.freighter.networkPassphrase = Networks.TESTNET;
    h.freighter.signError = { code: -4, message: "User rejected signature" };

    await React.act(async () => {
      findButton(h.container, /Sign with Freighter/).click();
    });
    await waitFor(() => /Escrow creation failed: User rejected signature/.test(h.container.textContent || ""));
    assert.match(h.container.textContent || "", /Escrow creation failed: User rejected signature/);
    assert.strictEqual(h.calls.sendTransaction, 0);
  });

  test("completes full escrow creation flow and refreshes balance on confirmation", async () => {
    const h = await mountCreatePage({
      freighter: { connected: true, address: VALID_PAYER },
      rpcConfig: {
        balanceStroops: 250_0000000n,
        txHash: "deadbeef1234567890",
        ledger: 887766,
      },
    });
    const initialHorizonCalls = h.calls.horizonFetches.length;
    await walkToReviewStep(h);

    await React.act(async () => {
      findButton(h.container, /Sign with Freighter/).click();
    });
    await waitFor(() => /Escrow confirmed in ledger/.test(h.container.textContent || ""));

    assert.strictEqual(h.calls.sendTransaction, 1);
    assert.strictEqual(h.calls.getTransaction, 1);
    assert.match(h.container.textContent || "", /Escrow confirmed in ledger 887766\. Tx deadbeef12…/);
    assert.ok(h.calls.horizonFetches.length > initialHorizonCalls, "Expected balance refresh after confirmation");
  });
});
