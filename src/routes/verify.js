const express = require('express')
const router = express.Router()
const { validateApiKey, normalizeApiKey } = require('../middlewares/authorization')
const { recordKeyClient, recordRejectedKey } = require('../utils/key-clients')

router.post('/verify', (req, res) => {
  const apiKey = req.body.apiKey
  const { isValid, isAdmin } = validateApiKey(apiKey)

  // The panel's own door counts like the API's (Qwen2API-34s): a key the browser still keeps after a change
  // is seen among the rejected, as the one of an API client is.
  if (!isValid) {
    recordRejectedKey(req)
    return res.status(401).json({
      status: 401,
      message: 'Unauthorized'
    })
  }
  recordKeyClient(req, normalizeApiKey(apiKey))

  res.status(200).json({
    status: 200,
    message: 'success',
    isAdmin: isAdmin
  })
})

module.exports = router
