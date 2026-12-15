import { expect, it } from "vitest";
import { HostSessions } from "../src/sessions.js";
import { HostTransactions } from "../src/transactions.js";

it("owns transaction history until close, independently of reset and fork", () => {
  const sessions = new HostSessions();
  const transactions = new HostTransactions(sessions);
  const request = sessions.openSession();
  const session = sessions.require(request.sessionId);
  expect(session.transactions).toBeUndefined();
  transactions.listBranches(request);
  const store = session.transactions;
  expect(store).toBeDefined();
  sessions.resetSession(request);
  expect(session.transactions).toBe(store);
  const fork = sessions.forkSession(request);
  transactions.listBranches(fork);
  expect(sessions.require(fork.sessionId).transactions).not.toBe(store);
  sessions.closeSession(request);
  expect(session.transactions).toBeUndefined();
  expect(() => transactions.listBranches(request)).toThrow("Unknown language session");
  expect(sessions.require(fork.sessionId).transactions).toBeDefined();
});
