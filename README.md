# Crypto Transaction Monitoring & Alert System

A Node.js backend script that listens to real-time admin crypto transaction events and sends enriched Slack alerts for high-risk withdrawals.

## Overview
This project is a Node.js-based real-time crypto transaction monitoring system.
It listens to live blockchain transaction events using WebSockets, processes
incoming data asynchronously, and sends formatted notifications to Slack.

The project demonstrates event-driven architecture, real-time data handling,
and secure management of sensitive credentials using environment variables.

## Features
- Real-time WebSocket listener for admin transaction events
- High withdrawal detection
- KYC Level 2 status evaluation
- Assigned VIP host tagging
- Session GGR calculation since last deposit (bets - bet wins)
- Remaining hot wallet funds calculation (USDC on ETH)
- Slack alert integration

## Tech Stack
- Node.js
- WebSocket (ws)
- Fetch API
- Slack Webhooks

## How It Works
1. Connects to admin crypto WebSocket
2. Listens for withdrawal events
3. Fetches user audit logs
4. Computes financial and risk metrics
5. Sends structured alerts to Slack

## Usage
```bash
npm install
node cryptoTransactionNotificationNew.js
