---
tags: [networking]
order:
  - stage: 请求全貌与本地交付
    members:
      - post/networking/layered-architecture-packet-journey
      - post/networking/ip-addressing-subnet-lan-delivery
  - stage: 跨网转发与端到端传输
    members:
      - post/networking/routing-forwarding-nat-virtual-interfaces
      - post/networking/transport-tcp-udp-socket-quic
  - stage: DNS 解析与 HTTPS 通信
    members:
      - post/networking/dns-resolution-caching-encrypted-queries
      - post/networking/http-evolution-tls-handshake-https
  - stage: 代理接管与路径诊断
    members:
      - post/networking/proxies-tunnels-transparent-interception
      - post/networking/network-diagnostics-performance-troubleshooting
title: "计算机网络系列"
description: "沿一次 HTTPS 访问，追踪数据从本机经路由、代理到达服务端的路径。"
---

从[一次冷启动 HTTPS 访问](/posts/networking/layered-architecture-packet-journey/#冷启动时客户端会发哪些报文)看请求的全程。遇到代理问题，可以从[代理接管的位置](/posts/networking/proxies-tunnels-transparent-interception/#tun-代理如何建立出站并交付回包)读起，再按[请求阶段](/posts/networking/network-diagnostics-performance-troubleshooting/#按请求阶段选择观测点)寻找证据。

## 本地实验与平台命令

示例使用 C17 和 POSIX Socket。先做[子网计算](/posts/networking/ip-addressing-subnet-lan-delivery/#算清一个-27-子网)和[回环半关闭实验](/posts/networking/transport-tcp-udp-socket-quic/#运行一次半关闭发送结束后继续接收)，再用 [Wireshark](/posts/networking/network-diagnostics-performance-troubleshooting/#wireshark-实验从一条连接验证阶段边界)对照应用输出与 TCP 报文。回环抓包需要捕获权限。

命令以 macOS 为主，Windows 和 Linux 可查[平台命令对照](/posts/networking/network-diagnostics-performance-troubleshooting/#平台命令对照)。做 [curl 代理对照](/posts/networking/proxies-tunnels-transparent-interception/#命令行验证先确认入站再对照解析位置)前，先确认本机代理与目标网站可达。

## 覆盖范围与延伸学习

八篇覆盖客户端、主机协议栈、代理和端到端排障。继续学习时，可从局域网延伸到 VLAN 与 802.11，从路由延伸到 OSPF 与 BGP，从代理延伸到 IPsec 与可观测性平台。

按教材对读时，Kurose 与 Ross《Computer Networking: A Top-Down Approach》第 2 章的 HTTP、DNS 对应本系列第五、六篇，第 3 章传输层对应第四篇，第 4 章网络层数据平面和第 6 章链路层分别对应第三、二篇。做实验时可对照作者的[分章讲授材料](https://gaia.cs.umass.edu/kurose_ross/lectures.php)和 [Wireshark 实验](https://gaia.cs.umass.edu/kurose_ross/wireshark.php)。
