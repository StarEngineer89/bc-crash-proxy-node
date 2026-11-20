// Every scraped page. To add one: create games/<name>.js exporting
// { name, url, collection, apiPrefix, wsPath, isReady, open, fetchHistory }
// and list it here.
import crash from './crash.js'
import crashx from './crashx.js'

export default [crash, crashx]
