import { HostTransactionStore } from "./store-transactions.js";
import type {
  SubmitTransactionRequest,
  SubmitTransactionResult,
  ListBranchesRequest,
  ListBranchesResult,
  GetSnapshotRequest,
  GetSnapshotResult,
  DiffSnapshotsRequest,
  DiffSnapshotsResult,
} from "./types.js";
import { type HostSessions } from "./sessions.js";
import { sessionIndexedDocuments } from "./reflection.js";

export class HostTransactions {
  readonly #defaultTxStore = new HostTransactionStore();
  constructor(private readonly sessions: HostSessions) {}

  #txStoreFor(sessionId?: string): HostTransactionStore {
    if (!sessionId) return this.#defaultTxStore;
    const session = this.sessions.require(sessionId);
    // Reset clears evaluated values but deliberately preserves the branch history.
    return session.transactions ??= new HostTransactionStore(sessionIndexedDocuments(session));
  }

  listBranches(request: ListBranchesRequest = {}): ListBranchesResult {
    const store = this.#txStoreFor(request.sessionId);
    return { branches: store.listBranches(), diagnostics: [] };
  }

  getSnapshot(request: GetSnapshotRequest = {}): GetSnapshotResult {
    const store = this.#txStoreFor(request.sessionId);
    return store.getSnapshot({
      ...(request.branch !== undefined ? { branch: request.branch } : {}),
      ...(request.snapshotHash !== undefined ? { snapshotHash: request.snapshotHash } : {}),
    });
  }

  diffSnapshots(request: DiffSnapshotsRequest): DiffSnapshotsResult {
    const store = this.#txStoreFor(request.sessionId);
    return store.diffSnapshots(request.from, request.to);
  }

  submitTransaction(request: SubmitTransactionRequest): SubmitTransactionResult {
    const store = this.#txStoreFor(request.sessionId);
    return store.submitTransaction(request);
  }
}
