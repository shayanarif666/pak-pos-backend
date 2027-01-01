/**
 * Runs an express handler without sending anything: resolves with the { status, payload } it replied with
 * (payload null when it only ended), rejects with the error it passed on.
 */
export function captureReply(handler, req) {
  return new Promise((resolve, reject) => {
    let status = 200
    const res = {
      status(code) {
        status = code
        return res
      },
      json(payload) {
        resolve({ status, payload })
        return res
      },
      send(payload) {
        return res.json(payload)
      },
      set() {
        return res
      },
      setHeader() {},
      end() {
        resolve({ status, payload: null })
      },
    }
    Promise.resolve(handler(req, res, (err) => (err ? reject(err) : resolve({ status, payload: null })))).catch(reject)
  })
}
