// Every scraped page. To add one: create games/<name>.js exporting
// { name, url, collection, apiPrefix, wsPath, isReady, open, recover, fetchHistory, memory }
// `recover` repairs the open tab in place; `open` (re)navigates and is the last resort.
// and list it here.
import crash from './crash.js'
import crashx from './crashx.js'

export default [crash, crashx]
