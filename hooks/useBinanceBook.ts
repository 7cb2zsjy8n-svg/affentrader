"use client";
import { useEffect, useState } from "react";
import type { OrderBook } from "@/types/trading";
import { binanceDepth } from "@/lib/market/binanceStream";
import { parseWireObject } from "@/lib/market/marketWire";

export function useBinanceBook(symbol: string | null) {
  const [book, setBook] = useState<OrderBook | null>(null);
  useEffect(() => {
    setBook(null);
    if (!symbol) return;
    let active = true;
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let lastBook = Date.now();
    const scheduleReconnect = () => {
      if (!active || retry) return;
      const delay = Math.min(30_000, 3_000 * 2 ** Math.min(attempt, 4));
      attempt += 1;
      retry = setTimeout(() => {
        retry = null;
        if (active) connect();
      }, delay);
    };
    const connect = () => {
      if (!active) return;
      let connection: WebSocket;
      try {
        connection = new WebSocket(`wss://data-stream.binance.vision/ws/${symbol.toLowerCase()}@depth10`);
      } catch {
        scheduleReconnect();
        return;
      }
      socket = connection;
      lastBook = Date.now();
      connection.onmessage = ({ data }) => {
        if (!active || connection !== socket) return;
        const message = parseWireObject(data);
        const depth = message && binanceDepth(message);
        if (!depth?.bids.length || !depth.asks.length) return;
        attempt = 0;
        lastBook = Date.now();
        setBook({ symbol, ...depth, time: lastBook, simulated: false });
      };
      connection.onerror = () => {
        if (connection.readyState === WebSocket.OPEN || connection.readyState === WebSocket.CONNECTING) {
          connection.close();
        }
      };
      connection.onclose = () => {
        if (!active || connection !== socket) return;
        socket = null;
        setBook(null);
        scheduleReconnect();
      };
    };
    connect();
    const watchdog = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (socket && socket.readyState === WebSocket.OPEN && Date.now() - lastBook > 15_000) {
        socket.close();
      }
    }, 5000);
    return () => {
      active = false;
      clearInterval(watchdog);
      if (retry) clearTimeout(retry);
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        socket.close();
      }
      socket = null;
    };
  }, [symbol]);
  return symbol && book?.symbol === symbol ? book : null;
}
