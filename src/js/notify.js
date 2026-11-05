// 通知和语音模块

import { showToast, toastSuccess, toastWarning, toastError, toastInfo, closeAllToasts } from './toast.js'

let _audioCtx = null;
let _voicesReady = false;
let _speechQueue = [];
let _speechBusy = false;
let _activeNotifications = []; // 跟踪活动的通知

// Mac需要主动触发voices加载，且需要用户交互
export function initVoices(chineseVoices, selectedVoice) {
  if (!('speechSynthesis' in window)) return;

  try {
    // 主动触发voices加载
    const voices = window.speechSynthesis.getVoices && window.speechSynthesis.getVoices();

    // 筛选中文语音
    if (voices && voices.length > 0) {
      const zhVoices = voices.filter(v => /zh|chinese/i.test(v.lang || ''));
      chineseVoices.value = zhVoices;

      // 设置默认语音：优先美嘉，其次婷婷
      if (!selectedVoice.value && zhVoices.length > 0) {
        const meijiaVoice = zhVoices.find(v => v.name.includes('美嘉'));
        const tingtingVoice = zhVoices.find(v => v.name.includes('婷婷'));
        selectedVoice.value = (meijiaVoice || tingtingVoice || zhVoices[0]).name;
      }
    }

    // Mac首次可能返回空数组，需要等待事件
    if (voices && voices.length > 0) {
      _voicesReady = true;
      return;
    }

    // 设置事件监听
    if (window.speechSynthesis.onvoiceschanged !== undefined) {
      window.speechSynthesis.onvoiceschanged = () => {
        const v = window.speechSynthesis.getVoices && window.speechSynthesis.getVoices();
        if (v && v.length > 0) {
          _voicesReady = true;
          // 更新中文语音列表
          const zhVoices = v.filter(voice => /zh|chinese/i.test(voice.lang || ''));
          chineseVoices.value = zhVoices;
          if (!selectedVoice.value && zhVoices.length > 0) {
            const tingtingVoice = zhVoices.find(voice => voice.name.includes('婷婷'));
            const meijiaVoice = zhVoices.find(voice => voice.name.includes('美嘉'));
            const googleVoice = zhVoices.find(voice => voice.name.includes('Google 普通话'));
            selectedVoice.value = (tingtingVoice || meijiaVoice || googleVoice || zhVoices[0]).name;
          }
        }
      };
    }

    // 备用定时器（某些Mac浏览器事件不触发）
    setTimeout(() => {
      if (!_voicesReady) {
        const v = window.speechSynthesis.getVoices && window.speechSynthesis.getVoices();
        if (v && v.length > 0) {
          const zhVoices = v.filter(voice => /zh|chinese/i.test(voice.lang || ''));
          chineseVoices.value = zhVoices;
          if (!selectedVoice.value && zhVoices.length > 0) {
            const googleVoice = zhVoices.find(voice => voice.name.includes('Google 普通话'));
            const tingtingVoice = zhVoices.find(voice => voice.name.includes('婷婷'));
            selectedVoice.value = (googleVoice || tingtingVoice || zhVoices[0]).name;
          }
        }
        _voicesReady = true;
      }
    }, 1000);
  } catch (e) {
    console.error('初始化语音引擎失败:', e);
  }
}

export function initAudio() {
  if (!_audioCtx) {
    try {
      _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    } catch (e) { _audioCtx = null; }
  }
  if (_audioCtx && _audioCtx.state === 'suspended') _audioCtx.resume();
}

export function playBeep(level = 1) {
  initAudio();
  if (!_audioCtx) return;
  const ctx = _audioCtx;
  const freqs = level === 1 ? [880] : level === 2 ? [1100, 980] : [660, 880, 1100, 990];
  const gain = ctx.createGain();
  gain.gain.value = 0.08;
  gain.connect(ctx.destination);
  let tStart = ctx.currentTime;
  freqs.forEach((f, i) => {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = f;
    const t0 = tStart + i * 0.13;
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(0.08, t0 + 0.02);
    gain.gain.setValueAtTime(0.08, t0 + 0.1);
    gain.gain.linearRampToValueAtTime(0, t0 + 0.12);
    osc.connect(gain);
    osc.start(t0);
    osc.stop(t0 + 0.15);
  });
}

export function fireNotify(title, body, level, isFileProtocol, selectedVoice) {
  let shown = false;
  try {
    if (!isFileProtocol && 'Notification' in window && Notification.permission === 'granted') {
      const notification = new Notification(title, {
        body,
        silent: false,
        requireInteraction: false
      });

      // 跟踪通知
      _activeNotifications.push(notification);
      notification.onclose = () => {
        const idx = _activeNotifications.indexOf(notification);
        if (idx !== -1) _activeNotifications.splice(idx, 1);
      };

      // Mac上通知可能需要事件处理
      notification.onclick = () => {
        notification.close();
        window.focus();
      };

      notification.onerror = (e) => {
        console.warn('通知显示失败:', e);
        const idx = _activeNotifications.indexOf(notification);
        if (idx !== -1) _activeNotifications.splice(idx, 1);
      };

      shown = true;
    }
  } catch (e) {
    console.error('发送通知失败:', e);
    shown = false;
  }
  showToast({ type: 'warning', message: title + ' ' + body, duration: 4500 });
  speakAlert(title, body, level, selectedVoice);
}

// Mac SpeechSynthesis修复：队列播放 + 状态恢复
let _speechBusySince = 0; // 记录 _speechBusy 变为 true / 最近一次播放进度的时间

// 根据文本长度估算合理的播放预算（毫秒）
// 中文 TTS rate=1.0 约 4~5 字/秒，按 4 字/秒保守估算，另加 8 秒引擎启动缓冲
// 限制在 15s ~ 90s 之间，避免极短/极长文本的边界问题
function estimateSpeechTimeout(text) {
  const len = (text || '').length;
  const base = Math.ceil((len / 4) * 1000) + 8000;
  return Math.min(90000, Math.max(15000, base));
}

function processNextSpeech(selectedVoice) {
  // 如果 _speechBusy 卡死超过 30 秒，强制重置（兜底机制）
  // 注：播放过程中 onstart/onboundary 会刷新 _speechBusySince，正常长语音不会被误判
  if (_speechBusy) {
    if (Date.now() - _speechBusySince > 30000) {
      console.warn('_speechBusy 卡死超过 30 秒，强制重置');
      _speechBusy = false;
    } else {
      return;
    }
  }
  
  if (_speechQueue.length === 0) return;

  const item = _speechQueue.shift();
  if (!item) return;

  _speechBusy = true;
  _speechBusySince = Date.now(); // 记录进入 busy 状态的时间
  const { text, level } = item;

  const doSpeak = () => {
    const voices = window.speechSynthesis.getVoices && window.speechSynthesis.getVoices();
    if (voices && voices.length > 0) {
      const zhVoices = voices.filter(v => /zh|chinese/i.test(v.lang || ''));
    }

    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'zh-CN';
    utter.rate = 1.0;
    utter.pitch = 1.0;
    utter.volume = 1.0;

    let voiceToUse = null;
    if (selectedVoice.value && voices && voices.length) {
      voiceToUse = voices.find(v => v.name === selectedVoice.value);
    }

    if (!voiceToUse && voices && voices.length) {
      const tingtingVoice = voices.find(v => v.name.includes('婷婷') && v.lang === 'zh-CN');
      const meijiaVoice = voices.find(v => v.name.includes('美嘉'));
      const googleVoice = voices.find(v => v.name.includes('Google 普通话'));
      const zhCNVoice = voices.find(v => v.lang === 'zh-CN');

      voiceToUse = tingtingVoice || meijiaVoice || googleVoice || zhCNVoice;
    }

    if (voiceToUse) {
      utter.voice = voiceToUse;
    } else {
      console.warn('未找到合适的语音，使用默认');
    }

    let completed = false;
    const startTime = Date.now();
    // 播放预算：按文本长度动态估算，而非固定 8 秒
    const budgetMs = estimateSpeechTimeout(text);
    let deadline = startTime + budgetMs;
    let watchdog = null;

    const clearWatchdog = () => {
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = null;
      }
    };

    // 结束当前语音并继续队列；aborted=true 时才 cancel 引擎
    const finishSpeech = (aborted, reason) => {
      if (completed) return;
      completed = true;
      clearWatchdog();
      if (aborted) {
        const elapsed = Date.now() - startTime;
        console.warn(`语音${reason || '超时'}(${elapsed}ms)，强制结束`);
        try { window.speechSynthesis.cancel(); } catch (e) { console.warn('取消语音失败:', e); }
        playBeep(level);
      }
      _speechBusy = false;
      setTimeout(() => processNextSpeech(selectedVoice), 200);
    };

    // 看门狗：到 deadline 仍未结束则视为超时
    const armWatchdog = () => {
      clearWatchdog();
      const remaining = Math.max(deadline - Date.now(), 0);
      watchdog = setTimeout(() => {
        if (completed) return;
        // 心跳：只要看门狗还在正常轮询，就刷新 busy 时间，避免 30s 兜底误判卡死
        _speechBusySince = Date.now();
        if (Date.now() < deadline) { armWatchdog(); return; }
        finishSpeech(true, '播放超时');
      }, remaining + 50);
    };

    // 收到播放进度（onstart/onboundary）时续期：只要引擎还在推进就不打断
    const extendDeadline = () => {
      if (completed) return;
      _speechBusySince = Date.now(); // 心跳，防止 busy 兜底误判卡死
      deadline = Math.max(deadline, Date.now() + 10000); // 每次进度后再给 10 秒
      // 硬上限：单条语音最长 90 秒，防止引擎永远播不完
      deadline = Math.min(deadline, startTime + 90000);
      armWatchdog();
    };

    armWatchdog();

    utter.onstart = () => {
      extendDeadline();
    };

    utter.onboundary = () => {
      extendDeadline();
    };

    utter.onend = () => {
      finishSpeech(false);
    };

    utter.onerror = (e) => {
      if (!completed) {
        const elapsed = Date.now() - startTime;
        console.error(`语音播放错误(${elapsed}ms):`, e.error, e);
        finishSpeech(true, '播放错误');
      }
    };

    // 关键修复：不再多次 cancel 引擎！
    // 仅在开始新播放前，确认引擎空闲。如果引擎未空闲，尝试一次性取消。
    if (window.speechSynthesis.speaking) {
      // 引擎仍在播放，取消以开始新任务
      window.speechSynthesis.cancel();
      // 给引擎一点时间处理取消
      setTimeout(() => {
        try {
          window.speechSynthesis.speak(utter);
        } catch (e) {
          console.error('语音合成调用失败:', e);
          finishSpeech(true, '调用失败');
        }
      }, 150);
    } else {
      try {
        window.speechSynthesis.speak(utter);
      } catch (e) {
        console.error('语音合成调用失败:', e);
        finishSpeech(true, '调用失败');
      }
    }
  };

    if (!_voicesReady && window.speechSynthesis.getVoices) {
    const checkVoices = (attempts = 0) => {
      const v = window.speechSynthesis.getVoices();
      if (v && v.length > 0) {
        _voicesReady = true;
        doSpeak();
      } else if (attempts < 10) {
        setTimeout(() => checkVoices(attempts + 1), 100);
      } else {
        console.warn('Voices未加载，使用默认设置');
        _voicesReady = true;
        doSpeak();
      }
    };
    checkVoices();
  } else {
    doSpeak();
  }
}

export function speakAlert(title, body, level, selectedVoice) {
  initAudio();

  try {
    if ('speechSynthesis' in window) {
      const cleanText = (title + '。' + body).replace(/[^\u4e00-\u9fa5a-zA-Z0-9，。！？、：；]+/g, ' ').trim();
      if (!cleanText) return;

      // 仅保留最近 5 条，避免告警风暴
      _speechQueue.push({ text: cleanText, level: level || 2 });
      if (_speechQueue.length > 5) _speechQueue.shift();

      processNextSpeech(selectedVoice);
      return;
    }
  } catch (e) {
    console.error('语音合成失败:', e);
  }

  // Fallback: 如果不支持 speechSynthesis 或出错，响铃
  playBeep(level || 2);
}

export function testNotify(isFileProtocol, selectedVoice) {
  initAudio();
  if ('Notification' in window) {
    if (Notification.permission === 'granted') {
      fireNotify('🔔 指标提醒测试', '通知与语音通道正常。您将在触发阈值时收到提醒。', 2, isFileProtocol, selectedVoice);
    } else if (Notification.permission === 'denied') {
      toastError('通知权限已被拒绝。请点击浏览器地址栏左侧 🔒 图标手动开启通知权限后再试。下方仍提供语音与站内提醒。');
      speakAlert('指标提醒测试', '站内提醒与语音通道正常。如需要系统通知请手动开启浏览器权限。', 2, selectedVoice);
    } else {
      toastInfo('即将请求系统通知权限。请在弹窗中点"允许"，请求后将立即发送一条测试通知。');
      try {
        Notification.requestPermission().then(r => {
          setTimeout(() => {
            if (r === 'granted') {
              fireNotify('🔔 指标提醒测试', '通知权限已开启。语音与系统通知通道正常。', 2, isFileProtocol, selectedVoice);
            } else {
              toastWarning('未开启系统通知，将自动降级为站内消息提醒 + 语音播报。');
              speakAlert('指标提醒测试', '语音播报通道正常。系统通知未开启时将使用站内提醒。', 2, selectedVoice);
            }
          }, 150);
        });
      } catch (e) {
        speakAlert('指标提醒测试', '语音播报通道正常。', 2, selectedVoice);
      }
    }
  } else {
    toastWarning('当前浏览器不支持系统通知，将使用站内消息 + 语音提醒。');
    speakAlert('指标提醒测试', '语音播报通道正常。', 2, selectedVoice);
  }
}

// 清除所有通知和语音
export function clearAllNotifications() {
  // 清空语音队列
  _speechQueue = [];
  
  // 取消正在播放的语音
  if ('speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch (e) {
      console.error('取消语音失败:', e);
    }
  }
  
  // 重置播放状态
  _speechBusy = false;
  
  // 关闭所有系统通知
  if (_activeNotifications.length > 0) {
    _activeNotifications.forEach(n => {
      try {
        n.close();
      } catch (e) { console.warn('关闭单个通知失败:', e) }
    });
    _activeNotifications = [];
  }
  
  // 清除 Toast 消息
  closeAllToasts();
  
  // 显示提示
  toastSuccess('通知已清空');
}