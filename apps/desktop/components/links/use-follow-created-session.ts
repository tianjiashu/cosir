import { useCallback, useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";

/** 请求发起时拿到的跳转：新会话建好后调用，用户还停在发起时的页面才跳过去，返回是否跳了。 */
export type FollowCreatedSession = (sessionId: number) => boolean;

/**
 * 跳到刚建好的会话：手动分叉与接受新会话提议共用。建会话要等后端，请求绑定发起时的路由；用户在等待中切了页，
 * 迟到的响应不抢回页面（新会话随目录推送进侧栏），由调用方据返回值另行提示。
 *
 * 用法：发起请求前调用一次 `begin()` 记下路由，拿到的函数在响应回来时调用；重试沿用同一个函数，仍按最初的路由判断。
 */
export function useFollowCreatedSession(): () => FollowCreatedSession {
  const navigate = useNavigate();
  const location = useLocation();
  const currentLocationKey = useRef<string | null>(location.key);
  useLayoutEffect(() => {
    currentLocationKey.current = location.key;
    return () => { currentLocationKey.current = null; };
  }, [location.key]);
  return useCallback(() => {
    const origin = currentLocationKey.current;
    return (sessionId) => {
      if (origin === null || currentLocationKey.current !== origin) return false;
      navigate(`/sessions/${sessionId}`);
      return true;
    };
  }, [navigate]);
}
