(function initEdgierMeetCameraGuard(root) {
  'use strict';

  const RECOVERABLE_ERROR_NAMES = new Set([
    'NotReadableError',
    'AbortError',
    'TrackStartError',
    'OverconstrainedError'
  ]);

  function isRecoverableCameraError(err) {
    if (!err) return false;
    const name = String(err.name || '');
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return false;
    }
    if (RECOVERABLE_ERROR_NAMES.has(name)) return true;
    const msg = String(err.message || '');
    return /could not start video source|device in use|failed to allocate|starting videoinput failed/i.test(msg);
  }

  function relaxNumericConstraint(val, fallbackIdeal) {
    if (val === undefined || val === null) return undefined;
    if (typeof val === 'number') return { ideal: val };
    if (typeof val === 'object') {
      const target = val.ideal ?? val.exact ?? val.max ?? val.min ?? fallbackIdeal;
      return target !== undefined ? { ideal: target } : undefined;
    }
    return undefined;
  }

  function relaxVideoConstraints(constraints, options = {}) {
    const dropExactDevice = Boolean(options.dropExactDevice);
    if (!constraints || typeof constraints !== 'object' || !constraints.video) {
      return constraints;
    }
    const next = { ...constraints };
    if (constraints.video === true) {
      next.video = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
      return next;
    }
    if (typeof constraints.video !== 'object') {
      return next;
    }

    const src = constraints.video;
    const relaxed = {};

    if (src.deviceId !== undefined) {
      if (dropExactDevice) {
        const id = typeof src.deviceId === 'string'
          ? src.deviceId
          : (src.deviceId.ideal ?? src.deviceId.exact);
        if (id) relaxed.deviceId = { ideal: id };
      } else {
        relaxed.deviceId = src.deviceId;
      }
    }

    const w = relaxNumericConstraint(src.width, 1280);
    const h = relaxNumericConstraint(src.height, 720);
    const fps = relaxNumericConstraint(src.frameRate, 30);

    // Cap overly aggressive relaxed targets to 1280x720@30fps for maximum UVC stability
    relaxed.width = w && w.ideal > 1280 ? { ideal: 1280 } : (w || { ideal: 1280 });
    relaxed.height = h && h.ideal > 720 ? { ideal: 720 } : (h || { ideal: 720 });
    relaxed.frameRate = fps && fps.ideal > 30 ? { ideal: 30 } : (fps || { ideal: 30 });

    if (src.facingMode !== undefined) {
      relaxed.facingMode = typeof src.facingMode === 'object' && src.facingMode.exact
        ? { ideal: src.facingMode.exact }
        : src.facingMode;
    }

    next.video = relaxed;
    return next;
  }

  const exported = {
    isRecoverableCameraError,
    relaxVideoConstraints
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }

  if (typeof window === 'undefined' || !root || !root.navigator || !root.navigator.mediaDevices) {
    return;
  }

  const md = root.navigator.mediaDevices;
  if (typeof md.getUserMedia !== 'function' || md.__edgierCameraGuardInstalled) {
    return;
  }

  const origGetUserMedia = md.getUserMedia.bind(md);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  md.getUserMedia = async function edgierGuardedGetUserMedia(constraints) {
    // Pass audio-only or empty requests straight through with zero overhead
    if (!constraints || !constraints.video) {
      return origGetUserMedia(constraints);
    }

    try {
      return await origGetUserMedia(constraints);
    } catch (firstErr) {
      if (!isRecoverableCameraError(firstErr)) {
        throw firstErr;
      }

      const isOverconstrained = String(firstErr?.name || '') === 'OverconstrainedError';

      // Retry 1: if OverconstrainedError, relax immediately; otherwise wait 250ms for UVC teardown race
      try {
        if (isOverconstrained) {
          return await origGetUserMedia(relaxVideoConstraints(constraints, { dropExactDevice: false }));
        }
        await sleep(250);
        return await origGetUserMedia(constraints);
      } catch (secondErr) {
        if (!isRecoverableCameraError(secondErr)) {
          throw secondErr;
        }
      }

      // Retry 2: wait 450ms and try relaxed 720p30 ideal constraints keeping selected deviceId
      try {
        await sleep(450);
        return await origGetUserMedia(relaxVideoConstraints(constraints, { dropExactDevice: false }));
      } catch (thirdErr) {
        if (!isRecoverableCameraError(thirdErr)) {
          throw thirdErr;
        }
      }

      // Retry 3 (last resort): relax exact deviceId to ideal in case device handle rotated
      await sleep(500);
      return await origGetUserMedia(relaxVideoConstraints(constraints, { dropExactDevice: true }));
    }
  };

  md.__edgierCameraGuardInstalled = true;
})(typeof globalThis !== 'undefined' ? globalThis : this);
