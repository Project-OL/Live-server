/**
 * Which live a socket is "in" (socket.data.streamId), and when a leave_stream may clear it.
 *
 * A fast swipe can deliver the old room's leave_stream after the new room's join_stream. That leave
 * must still leave the old socket.io room, but must not clear the socket's current stream or drop
 * it from the shared LIVE_ROOMS_ALL / LIVE_ROOMS_PARTY rooms: those now belong to the new live.
 *
 * @param {unknown} currentStreamId socket.data.streamId (undefined when the socket is in no live)
 * @param {unknown} leavingStreamId the streamId named by leave_stream
 * @returns {boolean} true when the leave is for the socket's current live (or it has none)
 */
export const leaveIsForCurrentStream = (currentStreamId, leavingStreamId) => {
    if (currentStreamId === undefined || currentStreamId === null || currentStreamId === '') return true;
    return String(currentStreamId) === String(leavingStreamId);
};
