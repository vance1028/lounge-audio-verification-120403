# 设备资料

RTP 头按 RFC 3550 的 v2，样本仅使用不带 CSRC 的 12 字节头。PT 96 表示人工合成的单声道 L16 大端 PCM，采样率 8000 Hz。流以 ssrc、sender boot 和 payload format 标识。序列 16 位，timestamp 32 位，允许自然回绕。新版控制盒在另一 UDP 接口发 {boot,ssrc,sampleAt,elapsedUsec,outputRoute}，老版仅提供本机采样号与开始事件。capture 的 frameAt 和控制盒 clock map 均依据同一台架参考时钟的不确定区间。
sourceAssets 为合成原信号，回采的 WAV 格式为标准 RIFF PCM 16 位、单通道小端，单个数组样本的时间按采样率确定。相邻区域可相互听见，若 calMic.mode=mono，可能不能在同一快照的混音中证明某个唯一来源。radiators 给接线标签、旧版可见范围和相邻区域。programWindows 是要保障的实际播报，testWindows 限制可安排的参考音；均为毫秒闭开区间。旧测试文件不含换盒后验收事实。
