'use strict'

/*
 * The addresses clients come from, per API key, since the start of the process (Qwen2API-34s, 2026-12-02).
 *
 * The owner asked to see, on a page of the panel, the unique addresses of the clients of every API key.
 * The application did not read a client's address at all; the key of a request was already on it
 * (req.apiKey, set by the two middlewares of src/middlewares/authorization.js).
 *
 * In memory only: a restart empties the tables and nothing goes to redis or to a file. Two bounds keep
 * the memory flat. A key holds at most MAX_CLIENTS_PER_KEY addresses — one more makes room by dropping
 * the client seen longest ago — and an address not seen for STALE_AFTER_MS is dropped at the next touch
 * of its table, by no timer of its own: a count that asks nothing is a day deep.
 *
 * The address is req.ip. By the public domain traefik stands before the application and names the client
 * in X-Forwarded-For, and one proxy step is trusted (src/server.js, `trust proxy`): the last entry of
 * that header, the one traefik wrote. A client that comes straight into the port brings no such header
 * and is the address of its socket — and can name another one in it: on that road the step trusted is
 * its own. An address that is not an IP address is not kept.
 *
 * Requests that carried no known key are counted apart (recordRejectedKey): the addresses and their
 * numbers, never the key itself. The key of a request is not kept here until it has passed the check.
 */

const { isIP } = require('node:net')

const MAX_CLIENTS_PER_KEY = 200
const STALE_AFTER_MS = 24 * 60 * 60 * 1000

// Set on a request by its first touch. A heavy endpoint passes the key check twice — the limiter of
// src/server.js and the route — and one request is one request.
const TOUCHED = Symbol('keyClients.touched')

// An API key → its clients: address → { ip, requests, firstSeen, lastSeen }
const clientsOfKey = new Map()
const rejectedClients = new Map()
let since = Date.now()

/**
 * An address as it is kept: the IPv4 client of a dual-stack socket is not `::ffff:a.b.c.d` but `a.b.c.d`.
 * @param {string} address - req.ip
 * @returns {string} the address, or '' when it is not an IP address
 */
const normalizeAddress = (address) => {
    if (typeof address !== 'string') return ''
    const candidate = address.toLowerCase()
    const unmapped = candidate.replace(/^::ffff:/, '')
    const kept = isIP(candidate) === 6 && isIP(unmapped) === 4 ? unmapped : candidate
    return isIP(kept) ? kept : ''
}

/**
 * Counts one request from an address in a table.
 * @param {Map<string, Object>} clients - address → client
 * @param {string} ip - a normalized address
 * @param {number} now - the time of the request
 * @returns {void}
 */
const touch = (clients, ip, now) => {
    // First, though the address is known: one not seen for a day is gone, and its return is a new row.
    for (const [address, seen] of clients) {
        if (now - seen.lastSeen > STALE_AFTER_MS) clients.delete(address)
    }
    let client = clients.get(ip)
    if (!client) {
        // Full: the client seen longest ago — of those seen within the day — makes room.
        if (clients.size >= MAX_CLIENTS_PER_KEY) {
            let oldest = null
            for (const seen of clients.values()) {
                if (oldest === null || seen.lastSeen < oldest.lastSeen) oldest = seen
            }
            clients.delete(oldest.ip)
        }
        client = { ip, requests: 0, firstSeen: now, lastSeen: now }
        clients.set(ip, client)
    }
    client.requests += 1
    client.lastSeen = now
}

/**
 * The clients of a table, the stale dropped, the latest first, as copies.
 * @param {Map<string, Object>} clients - address → client
 * @returns {Object[]} [{ ip, requests, firstSeen, lastSeen }]
 */
const listed = (clients) => {
    const now = Date.now()
    for (const [address, seen] of clients) {
        if (now - seen.lastSeen > STALE_AFTER_MS) clients.delete(address)
    }
    return [...clients.values()]
        .sort((left, right) => right.lastSeen - left.lastSeen)
        .map(({ ip, requests, firstSeen, lastSeen }) => ({ ip, requests, firstSeen, lastSeen }))
}

/**
 * Counts a request that carried a valid key, once however many times its key is checked.
 * @param {Object} req - the request, with req.ip
 * @param {string} apiKey - the key as validated
 * @returns {void}
 */
const recordKeyClient = (req, apiKey) => {
    if (typeof apiKey !== 'string' || apiKey === '' || !req || req[TOUCHED]) return
    req[TOUCHED] = true
    const ip = normalizeAddress(req.ip)
    if (ip === '') return
    if (!clientsOfKey.has(apiKey)) clientsOfKey.set(apiKey, new Map())
    touch(clientsOfKey.get(apiKey), ip, Date.now())
}

/**
 * Counts a request that carried no known key.
 * @param {Object} req - the request, with req.ip
 * @returns {void}
 */
const recordRejectedKey = (req) => {
    if (!req || req[TOUCHED]) return
    req[TOUCHED] = true
    const ip = normalizeAddress(req.ip)
    if (ip !== '') touch(rejectedClients, ip, Date.now())
}

/**
 * What the page shows: every key of the list — used since the start or not — then every key that was
 * valid when it came and is in the list no more, then the rejected apart.
 * @param {Object} configuration
 * @param {string[]} configuration.keys - the keys the server knows (config.apiKeys)
 * @param {string|null} configuration.adminKey - the one of them that is the administrator's
 * @returns {{ since: number, keys: Object[], rejected: { clients: Object[] } }}
 */
const keyClientsSnapshot = ({ keys, adminKey } = {}) => {
    const known = new Set()
    const rows = []
    for (const key of Array.isArray(keys) ? keys : []) {
        if (typeof key !== 'string' || key === '' || known.has(key)) continue
        known.add(key)
        rows.push({ key, isAdmin: key === adminKey, clients: listed(clientsOfKey.get(key) || new Map()) })
    }
    for (const [key, clients] of clientsOfKey) {
        if (known.has(key)) continue
        const clientsListed = listed(clients)
        // Gone from the list and seen by no one for a day: nothing is left to show of it.
        if (clientsListed.length === 0) { clientsOfKey.delete(key); continue }
        rows.push({ key, isAdmin: key === adminKey, clients: clientsListed })
    }
    return { since, keys: rows, rejected: { clients: listed(rejectedClients) } }
}

/**
 * Empties the tables and starts the count again — for the tests.
 * @returns {void}
 */
const resetKeyClients = () => {
    clientsOfKey.clear()
    rejectedClients.clear()
    since = Date.now()
}

module.exports = {
    MAX_CLIENTS_PER_KEY,
    STALE_AFTER_MS,
    recordKeyClient,
    recordRejectedKey,
    keyClientsSnapshot,
    resetKeyClients
}
