import { BIP32Path, HDWallet, HDWalletInfo } from "./wallet";

export interface NanoGetAddress {
  addressNList: BIP32Path;
  showDisplay?: boolean;
}

export interface NanoGetAccountPaths {
  accountIdx: number;
}

export interface NanoAccountPath {
  addressNList: BIP32Path;
}

export interface NanoWalletInfo extends HDWalletInfo {
  readonly _supportsNanoInfo: boolean;
  nanoGetAccountPaths(msg: NanoGetAccountPaths): Array<NanoAccountPath>;
}

export interface NanoWallet extends NanoWalletInfo, HDWallet {
  readonly _supportsNano: boolean;
  nanoGetAddress(msg: NanoGetAddress): Promise<string | null>;
}
