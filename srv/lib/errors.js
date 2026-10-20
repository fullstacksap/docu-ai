'use strict'
class S4Error extends Error {
  constructor (message, { status, code } = {}) {
    super(message)
    this.name = 'S4Error'
    this.status = status
    this.code = code
  }
}
module.exports = { S4Error }
