// Stands for the modules that the client loads and does not use in a page.
// The client makes an https.Agent for a WebSocket, which a page has no use for.
module.exports = { STATUS_CODES: {}, Agent: class {} };
