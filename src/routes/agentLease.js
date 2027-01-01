const crypto = require('node:crypto');
const express = require('express');
const { COLLECTIONS, getDb } = require('../firestoreStore');
const { isActive, statusOf } = require('../services/core');

function hashToken(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function createAgentLeaseRouter({ db: suppliedDb } = {}) {
  const router = express.Router({ mergeParams: true });

  // A long-lived authenticated stream wakes the shop agent only when a queued job appears.
  router.get('/events', async (request, response) => {
    const tokenMatch = /^Bearer\\s+(.+)$/i.exec(request.get('authorization') || '');
    if (!tokenMatch) return response.status(401).json({ error: 'Invalid print-agent token' });

    const db = suppliedDb || getDb();
    let shopSnapshot;
    try {
      shopSnapshot = await db.collection(COLLECTIONS.shops)
        .where('public_id', '==', request.params.shopId)
        .where('agent_token_hash', '==', hashToken(tokenMatch[1]))
        .limit(1).get();
    } catch (error) {
      return response.status(500).json({ error: 'Could not authenticate print agent' });
    }
    if (shopSnapshot.empty) return response.status(401).json({ error: 'Invalid print-agent token' });

    const shopDoc = shopSnapshot.docs[0];
    const shop = shopDoc.data();
    if (!isActive(shop)) return response.status(423).json({ error: `Shop access is ${statusOf(shop)}` });

    response.status(200);
    response.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders?.();
    response.write(': Print Wallah agent stream connected\\n\\n');

    let closed = false;
    let unsubscribe = () => {};
    const touchShop = async () => {
      const now = new Date().toISOString();
      await shopDoc.ref.update({
        agent_name: 'Shop print agent',
        agent_last_seen: now,
        updated_at: now,
      });
    };
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      clearInterval(heartbeat);
      unsubscribe();
    };
    const keepAlive = setInterval(() => {
      if (!closed) response.write(': keep-alive\\n\\n');
    }, 20000);
    const heartbeat = setInterval(() => {
      if (!closed) touchShop().catch((error) => {
        console.error('Print-agent stream heartbeat failed:', error.message);
        response.write('event: stream-error\\ndata: {}\\n\\n');
        response.end();
      });
    }, 45000);
    request.on('close', close);
    response.on('close', close);

    try {
      await touchShop();
      const queuedJobs = db.collection(COLLECTIONS.printJobs)
        .where('shop_id', '==', shopDoc.id)
        .where('status', '==', 'queued');
      unsubscribe = queuedJobs.onSnapshot((snapshot) => {
        for (const change of snapshot.docChanges()) {
          if (change.type !== 'added' || closed) continue;
          response.write(`event: job\\ndata: ${JSON.stringify({ jobId: change.doc.id })}\\n\\n`);
        }
      }, (error) => {
        console.error('Print-agent Firestore listener failed:', error.message);
        if (!closed) {
          response.write('event: stream-error\\ndata: {}\\n\\n');
          response.end();
        }
      });
    } catch (error) {
      close();
      if (!response.headersSent) return response.status(500).json({ error: 'Could not start print-agent event stream' });
      response.end();
    }
  });

  router.post('/jobs/:jobId/heartbeat', async (request, response, next) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.params.jobId)) {
      return response.status(400).json({ error: 'Invalid print job id' });
    }
    const tokenMatch = /^Bearer\\s+(.+)$/i.exec(request.get('authorization') || '');
    if (!tokenMatch) return response.status(401).json({ error: 'Invalid print-agent token' });
    try {
      const db = suppliedDb || getDb();
      const shopSnapshot = await db.collection(COLLECTIONS.shops)
        .where('public_id', '==', request.params.shopId)
        .where('agent_token_hash', '==', hashToken(tokenMatch[1]))
        .limit(1).get();
      if (shopSnapshot.empty) return response.status(401).json({ error: 'Invalid print-agent token' });
      const shopRef = shopSnapshot.docs[0].ref;
      const jobRef = db.collection(COLLECTIONS.printJobs).doc(String(request.params.jobId));
      const now = new Date().toISOString();
      const renewed = await db.runTransaction(async (transaction) => {
        const [jobSnapshot, currentShop] = await Promise.all([transaction.get(jobRef), transaction.get(shopRef)]);
        if (!jobSnapshot.exists || !currentShop.exists) return false;
        const job = jobSnapshot.data();
        if (job.shop_id !== shopRef.id || job.claimed_by !== 'print-agent' || job.status !== 'claimed') return false;
        transaction.update(jobRef, { claimed_at: now, updated_at: now });
        transaction.update(shopRef, { agent_last_seen: now, updated_at: now });
        return true;
      });
      if (!renewed) return response.status(409).json({ error: 'Job lease is no longer active' });
      return response.json({ ok: true });
    } catch (error) {
      return next(error);
    }
  });
  return router;
}

module.exports = { createAgentLeaseRouter };
