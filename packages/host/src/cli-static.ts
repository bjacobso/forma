#!/usr/bin/env node
import { runCli } from "./cli-dispatch.js";

// SEA has no external peer packages and requires a CommonJS-compatible entry.
void runCli(process.argv.slice(2));
