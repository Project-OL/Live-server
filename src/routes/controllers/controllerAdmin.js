import express from 'express';
import { authenticateAdmin } from '../../middlewares/adminAuthMiddleware.js';
import {
  applyUserRestrictionService,
  getUserRestrictionsHistory,
  getUserActiveRestrictions,
  clearRestrictionByIdService,
  clearRestrictionsByTypeService,
  VALID_RESTRICTION_TYPES
} from '../service/serviceAdmin.js';
import { listLiveFailures } from '../../services/liveFailureLog.service.js';
import { clientMessage } from '../../utils/clientError.js';
import { LIVE_STATE_EVENT } from '../service/liveState.js';

const router = express.Router();

// ==========================================
// ADMIN ENDPOINTS (/api/v1/admin/users/...)
// ==========================================

/**
 * Apply one restriction for a user
 * POST /api/v1/admin/users/:userId/restrictions
 * POST /admin/users/:userId/restrictions
 */
export const applyUserRestriction = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const { type, restrictedUntil, reason, reportId } = req.body;
    const adminId = req.userId || req.user?.id || 'system_admin';
    const adminRole = req.adminUser?.role;

    if (!type || !restrictedUntil) {
      return res.status(400).json({
        success: false,
        message: 'Both type and restrictedUntil are required fields.'
      });
    }

    const restriction = await applyUserRestrictionService({
      userId,
      type,
      restrictedUntil,
      reason,
      reportId,
      adminId,
      adminRole
    });

    return res.status(201).json({
      success: true,
      message: `Restriction ${type} applied successfully until ${restrictedUntil}`,
      data: restriction
    });
  } catch (err) {
    return res.status(err.statusCode || 400).json({
      success: false,
      message: clientMessage(err, 'Failed to apply restriction'),
      ...(err.code && { code: err.code })
    });
  }
};

/**
 * List restrictions for a user
 * GET /api/v1/admin/users/:userId/restrictions
 * GET /admin/users/:userId/restrictions
 */
export const getUserRestrictions = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const restrictions = await getUserRestrictionsHistory(userId);

    return res.status(200).json({
      success: true,
      data: restrictions
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: clientMessage(err, 'Failed to fetch restrictions')
    });
  }
};

/**
 * Clear a specific restriction by ID
 * DELETE /api/v1/admin/users/:userId/restrictions/:restrictionId
 * DELETE /admin/users/:userId/restrictions/:restrictionId
 */
export const clearUserRestrictionById = async (req, res, next) => {
  try {
    const { userId, restrictionId } = req.params;
    const adminId = req.userId || req.user?.id || 'system_admin';

    const cleared = await clearRestrictionByIdService(userId, restrictionId, adminId);

    if (!cleared) {
      return res.status(404).json({
        success: false,
        message: 'Restriction not found or already cleared.'
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Restriction cleared successfully.'
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: clientMessage(err, 'Failed to clear restriction')
    });
  }
};

/**
 * Clear restriction by type
 * POST /api/v1/admin/users/:userId/restrictions/:type/clear
 * POST /admin/users/:userId/restrictions/:type/clear
 */
export const clearUserRestrictionByType = async (req, res, next) => {
  try {
    const { userId, type } = req.params;
    const adminId = req.userId || req.user?.id || 'system_admin';

    if (!VALID_RESTRICTION_TYPES.includes(type)) {
      return res.status(400).json({
        success: false,
        message: `Invalid restriction type. Must be one of: ${VALID_RESTRICTION_TYPES.join(', ')}`
      });
    }

    const count = await clearRestrictionsByTypeService(userId, type, adminId);

    return res.status(200).json({
      success: true,
      message: `Cleared ${count} active restriction(s) of type ${type}.`,
      clearedCount: count
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: clientMessage(err, 'Failed to clear restriction by type')
    });
  }
};

/**
 * User self check active restrictions
 * GET /api/v1/users/me/restrictions
 * GET /users/me/restrictions
 */
export const getMyRestrictions = async (req, res, next) => {
  try {
    const userId = req.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const activeRestrictions = await getUserActiveRestrictions(userId);

    return res.status(200).json({
      success: true,
      data: activeRestrictions
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: clientMessage(err, 'Failed to fetch active restrictions')
    });
  }
};

/**
 * Recent go-live / join / connect failures (LIVE-06), newest first.
 * GET /api/v1/admin/live/failures?kind=&userId=&streamId=&code=&severity=&area=&page=&limit=
 */
export const getLiveFailures = async (req, res) => {
  try {
    const data = await listLiveFailures({
      kind: req.query.kind,
      userId: req.query.userId,
      streamId: req.query.streamId,
      code: req.query.code,
      severity: req.query.severity,
      area: req.query.area,
      page: req.query.page,
      limit: req.query.limit
    });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: clientMessage(err, 'Failed to load live failures')
    });
  }
};

// Admin Endpoints
/**
 * LIVE-71 (B-7), staging only (LIVE_TEST_TOOLS=on): POST /admin/live/test-state
 * { streamId, state, reason?, message? } sends one `live_state` message into a live room, so every
 * viewer message can be checked on a phone without staging a real failure. Nothing is stored and
 * the live is never ended ("ended" only sends the message). 404 when the switch is off.
 */
const TEST_STATES = new Set(['live', 'away', 'camera_off', 'switching', 'reconnecting', 'host_weak', 'ended']);
const sendTestLiveState = async (req, res) => {
    if (String(process.env.LIVE_TEST_TOOLS || '').trim().toLowerCase() !== 'on') {
        return res.status(404).json({ success: false, message: 'Not found' });
    }
    const { streamId, state, reason, message } = req.body || {};
    if (typeof streamId !== 'string' || !streamId || streamId.length > 100 || !TEST_STATES.has(state)) {
        return res.status(400).json({ success: false, message: `streamId and state (${[...TEST_STATES].join(', ')}) are required.` });
    }
    const payload = {
        streamId,
        state,
        since: Date.now(),
        ...(typeof reason === 'string' && reason ? { reason: reason.slice(0, 64) } : {}),
        ...(typeof message === 'string' && message ? { message: message.slice(0, 200) } : {}),
        test: true,
    };
    // Loaded lazily, like the other socket callers outside the socket module.
    const { broadcastToStream } = await import('../service/socket-live-service.js');
    broadcastToStream(streamId, LIVE_STATE_EVENT, payload);
    console.log(`[Live State] test message by admin ${req.adminUser?.id || 'unknown'}: ${JSON.stringify(payload)}`);
    return res.json({ success: true, sent: payload });
};

router.get('/live/failures', authenticateAdmin, getLiveFailures);
router.post('/live/test-state', authenticateAdmin, sendTestLiveState);
router.post('/users/:userId/restrictions', authenticateAdmin, applyUserRestriction);
router.get('/users/:userId/restrictions', authenticateAdmin, getUserRestrictions);
router.delete('/users/:userId/restrictions/:restrictionId', authenticateAdmin, clearUserRestrictionById);
router.post('/users/:userId/restrictions/:type/clear', authenticateAdmin, clearUserRestrictionByType);

export default router;
