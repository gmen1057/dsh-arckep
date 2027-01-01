// Every test must supply an HTTP double or use the loopback fixture. Mark
// unexpected calls as failures even when a caller handles the network error.
const local = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
    process.exitCode = 1
    throw new Error('External fetch blocked in tests')
  }
  return local(input, { ...init, redirect: 'manual' })
}
