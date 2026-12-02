# functions_parked — dormant server API from a parallel template session

Moved out of functions/ because its files had unresolved import paths
(../../lib vs ../../../lib) and syntax bugs that block the **whole** Pages
Functions build in wrangler (29 errors), even though ZanSoft's frontend
never calls these endpoints.

ZanSoft actually uses:
  functions/api/download.js   (R2 / Drive direct downloads)
  functions/api/upload.js     (R2 upload + Drive backup)

Restore any of these later by copying them back under functions/ and
fixing the documented path depth + the 'row' const bug in admin/upload/init.js.
