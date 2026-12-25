'use strict';

/**
 * Portal chat.
 *
 * Allowed conversations:
 *  - Linked parent <-> student (family chat).
 *  - Parent <-> finance admin at the same school (payments questions).
 *
 * Students may send at most 2 messages per calendar day (UTC); the limit is
 * enforced server-side. Parents and finance admins also have a per-account
 * burst/day limit so a single account cannot flood the chat or the server.
 */

const express = require('express');
const {
  sameValue,
  getUserById,
  listUsers,
  listChatMessages,
  createChatMessage,
  listChatMessagesBySenderSince
} = require('../supabase');
const { requireAuth } = require('../middleware/auth');
const { validateChatMessage } = require('../middleware/validation');

const router = express.Router();

const LINK_ERROR = 'You can only chat with your linked child, your linked parent, or a finance admin at your school.';
const STUDENT_DAILY_LIMIT = 2;

/* Per-account flood guard: sliding window kept in process memory. */
const BURST_WINDOW_MS = 60 * 1000;
const BURST_LIMIT = 20;
const DAILY_LIMIT = 300;
const sendHistory = new Map();

function checkSendRate(userId) {
  const key = String(userId);
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const list = (sendHistory.get(key) || []).filter(function (t) { return t > dayAgo; });
  const lastMinute = list.filter(function (t) { return t > now - BURST_WINDOW_MS; });
  if (lastMinute.length >= BURST_LIMIT) {
    const oldest = lastMinute[0];
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + BURST_WINDOW_MS - now) / 1000)) };
  }
  if (list.length >= DAILY_LIMIT) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((list[0] + 24 * 60 * 60 * 1000 - now) / 1000)) };
  }
  list.push(now);
  sendHistory.set(key, list);
  /* Opportunistically prune very old keys so the map cannot grow forever. */
  if (sendHistory.size > 5000) {
    sendHistory.forEach(function (stamps, k) {
      if (!stamps.length || stamps[stamps.length - 1] <= dayAgo) sendHistory.delete(k);
    });
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

function isLinked(caller, other) {
  if (!caller || !other) return false;
  const callerRole = String(caller.role || '').toUpperCase();
  const otherRole = String(other.role || '').toUpperCase();
  if (callerRole === 'PARENT' && otherRole === 'STUDENT') {
    return sameValue(other.parent_id, caller.id);
  }
  if (callerRole === 'STUDENT' && otherRole === 'PARENT') {
    return sameValue(caller.parent_id, other.id);
  }
  const isFinancePair = (callerRole === 'PARENT' && otherRole === 'FINANCE_ADMIN') ||
    (callerRole === 'FINANCE_ADMIN' && otherRole === 'PARENT');
  if (isFinancePair) {
    return Boolean(caller.school_code && other.school_code &&
      sameValue(caller.school_code, other.school_code) &&
      caller.approved !== false && other.approved !== false);
  }
  return false;
}

function startOfTodayIso() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

async function studentQuota(userId) {
  const sentToday = await listChatMessagesBySenderSince(userId, startOfTodayIso());
  return {
    limit: STUDENT_DAILY_LIMIT,
    sent: sentToday.length,
    remaining: Math.max(0, STUDENT_DAILY_LIMIT - sentToday.length)
  };
}

function chatDto(msg, callerId) {
  return {
    id: msg.id,
    senderId: msg.sender_id,
    receiverId: msg.receiver_id,
    message: msg.message,
    timestamp: msg.timestamp,
    isSender: sameValue(msg.sender_id, callerId)
  };
}

function contactDto(user, extra) {
  return Object.assign({
    id: user.id,
    username: user.username,
    role: String(user.role || '').toUpperCase(),
    phone_number: user.phone_number || null,
    avatar_url: user.avatar_url || null,
    class_name: user.class_name || null,
    school_code: user.school_code || null
  }, extra || {});
}

/* GET /api/chat/quota — remaining student messages for today */
router.get('/quota', requireAuth, async function (req, res, next) {
  try {
    const role = String(req.user.role || '').toUpperCase();
    if (role !== 'STUDENT') {
      return res.json({ limit: null, sent: null, remaining: null });
    }
    const quota = await studentQuota(req.user.id);
    return res.json(quota);
  } catch (err) {
    return next(err);
  }
});

/* GET /api/chat/contacts — people this account is allowed to chat with */
router.get('/contacts', requireAuth, async function (req, res, next) {
  try {
    const role = String(req.user.role || '').toUpperCase();
    const contacts = [];
    if (role === 'PARENT') {
      const schoolUsers = req.user.school_code ? await listUsers({ schoolCode: req.user.school_code }) : [];
      schoolUsers.forEach(function (u) {
        if (String(u.role || '').toUpperCase() === 'STUDENT' && sameValue(u.parent_id, req.user.id)) {
          contacts.push(contactDto(u, { relationship: 'child' }));
        } else if (String(u.role || '').toUpperCase() === 'FINANCE_ADMIN' && u.approved !== false) {
          contacts.push(contactDto(u, { relationship: 'finance_admin' }));
        }
      });
    } else if (role === 'STUDENT') {
      if (req.user.parent_id) {
        const parent = await getUserById(req.user.parent_id);
        if (parent && String(parent.role || '').toUpperCase() === 'PARENT' && parent.approved !== false) {
          contacts.push(contactDto(parent, { relationship: 'parent' }));
        }
      }
    } else if (role === 'FINANCE_ADMIN') {
      const parents = req.user.school_code ? await listUsers({ schoolCode: req.user.school_code, role: 'PARENT' }) : [];
      parents.forEach(function (p) {
        if (p.approved !== false) contacts.push(contactDto(p, { relationship: 'parent' }));
      });
    }
    return res.json(contacts);
  } catch (err) {
    return next(err);
  }
});

/* GET /api/chat/messages/:otherUserId */
router.get('/messages/:otherUserId', requireAuth, async function (req, res, next) {
  try {
    const other = await getUserById(req.params.otherUserId);
    if (!other) return res.status(404).json({ message: 'Chat participant not found.' });
    if (!isLinked(req.user, other)) return res.status(403).json({ message: LINK_ERROR });

    const messages = await listChatMessages(req.user.id, other.id);
    return res.json(messages.map(function (m) { return chatDto(m, req.user.id); }));
  } catch (err) {
    return next(err);
  }
});

/* POST /api/chat/messages  body { receiverId, message } */
router.post('/messages', requireAuth, validateChatMessage, async function (req, res, next) {
  try {
    const body = req.body || {};
    const receiver = await getUserById(body.receiverId);
    if (!receiver) return res.status(404).json({ message: 'Chat recipient not found.' });
    if (!isLinked(req.user, receiver)) return res.status(403).json({ message: LINK_ERROR });

    const senderRole = String(req.user.role || '').toUpperCase();
    if (senderRole === 'STUDENT') {
      const quota = await studentQuota(req.user.id);
      if (quota.remaining <= 0) {
        return res.status(429).json({
          message: 'Students can send up to ' + STUDENT_DAILY_LIMIT + ' chat messages per day. Please try again tomorrow.',
          limit: STUDENT_DAILY_LIMIT,
          remaining: 0
        });
      }
    } else {
      const rate = checkSendRate(req.user.id);
      if (!rate.allowed) {
        return res.status(429).json({
          message: 'You are sending messages too quickly. Please wait ' + rate.retryAfterSeconds + ' seconds and try again.',
          retryAfterSeconds: rate.retryAfterSeconds
        });
      }
    }

    const created = await createChatMessage({
      sender_id: req.user.id,
      receiver_id: receiver.id,
      message: String(body.message).trim(),
      timestamp: new Date().toISOString()
    });

    const response = {
      message: 'Message sent.',
      chat: chatDto(created, req.user.id)
    };
    if (senderRole === 'STUDENT') {
      const quotaAfter = await studentQuota(req.user.id);
      response.quota = quotaAfter;
    }
    return res.json(response);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
module.exports.STUDENT_DAILY_LIMIT = STUDENT_DAILY_LIMIT;
module.exports.isLinked = isLinked;
