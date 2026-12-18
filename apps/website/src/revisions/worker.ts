import { compare, type Sources } from "./compare";

self.onmessage = async ({ data }: MessageEvent<Sources>) => {
  try {
    self.postMessage({ result: await compare(data) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
