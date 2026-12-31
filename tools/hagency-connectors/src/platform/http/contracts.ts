export interface HostCoordinator {
  reserve(host: string, spacing: number): number;
  cooldown(host: string, until: string): void;
  close?(): void;
}
export interface ResponseCache {
  transport?: HostCoordinator;
}
