// Minimal CIP-30 wallet injection typing (window.cardano).
export interface Cip30WalletApi {
  enable(): Promise<unknown>;
  isEnabled(): Promise<boolean>;
  apiVersion: string;
  name: string;
  icon: string;
  getBalance(): Promise<string>;
  getChangeAddress(): Promise<string>;
  getUsedAddresses(): Promise<string[]>;
  getUnusedAddresses(): Promise<string[]>;
  getRewardAddresses(): Promise<string[]>;
  getNetworkId(): Promise<number>;
  signTx(tx: string, partialSign?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
}

declare global {
  interface Window {
    cardano?: Record<string, Cip30WalletApi | undefined> & {
      eternl?: Cip30WalletApi;
      nami?: Cip30WalletApi;
      lace?: Cip30WalletApi;
    };
  }
}

export {};
