'use strict';

/**
 * Parent <-> student family chat.
 *
 * Only linked parents and students can chat. Students may send at most
 * 2 messages per calendar day (UTC); the limit is enforced server-side.
 */

const express = require('express');
const {
  sameValue,
  getUserById,
  listChatMessages,
  createChatMessage,
  listChatMessagesBySenderSince
} = require('../supabase');
const { requireAuth } = require('../middleware/auth');
const { validateChatMessage } = require('../middleware/validation');

const router = express.Router();

const LINK_ERROR = 'You can only chat with your linked parent or child.';
const STUDENT_DAILY_LIMIT = 2;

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
