import Foundation
import Virtualization
import Darwin
import CryptoKit

// A task-owned VM. JSON-lines control stays outside the guest; only explicit
// host-initiated vsock forwards reach the guest. Preview Ethernet has no uplink.
final class Runner {
    let vm: VZVirtualMachine
    var retained: [Any] = []
    var forwarding: [Int32] = []
    let outputLock = NSLock()
    init(root: String, isolated: Bool) throws {
        let url = URL(fileURLWithPath: root)
        let config = VZVirtualMachineConfiguration()
        config.cpuCount = 1
        config.memorySize = 2 * 1024 * 1024 * 1024
        let platform = VZGenericPlatformConfiguration()
        let identifier = url.appendingPathComponent("machine-id")
        if let data = try? Data(contentsOf: identifier), let id = VZGenericMachineIdentifier(dataRepresentation: data) { platform.machineIdentifier = id }
        else { try platform.machineIdentifier.dataRepresentation.write(to: identifier) }
        config.platform = platform
        let boot = VZEFIBootLoader()
        let efi = url.appendingPathComponent("efi")
        boot.variableStore = FileManager.default.fileExists(atPath: efi.path) ? VZEFIVariableStore(url: efi) : try VZEFIVariableStore(creatingVariableStoreAt: efi)
        config.bootLoader = boot
        let disk = try VZDiskImageStorageDeviceAttachment(url: url.appendingPathComponent("disk.raw"), readOnly: false, cachingMode: .uncached, synchronizationMode: .fsync)
        config.storageDevices = [VZVirtioBlockDeviceConfiguration(attachment: disk)]
        config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
        config.socketDevices = [VZVirtioSocketDeviceConfiguration()]
        let network = VZVirtioNetworkDeviceConfiguration()
        // Independent live VMs have distinct hardware identities; a working
        // fork copies machine-id and therefore preserves the saved NIC identity.
        var mac = Array(SHA256.hash(data: platform.machineIdentifier.dataRepresentation).prefix(6))
        mac[0] = (mac[0] & 0xfe) | 0x02
        network.macAddress = VZMACAddress(string: mac.map { String(format: "%02x", $0) }.joined(separator: ":"))!
        if isolated {
            var pair: [Int32] = [0, 0]
            guard socketpair(AF_UNIX, SOCK_DGRAM, 0, &pair) == 0 else { throw POSIXError(.EIO) }
            let attachment = FileHandle(fileDescriptor: pair[0], closeOnDealloc: true)
            network.attachment = VZFileHandleNetworkDeviceAttachment(fileHandle: attachment)
            retained += [attachment, FileHandle(fileDescriptor: pair[1], closeOnDealloc: true)]
            // Drain frames without forwarding any to a host or network interface.
            DispatchQueue.global().async { var bytes = [UInt8](repeating: 0, count: 65536); while recv(pair[1], &bytes, bytes.count, 0) > 0 {} }
        } else { network.attachment = VZNATNetworkDeviceAttachment() }
        config.networkDevices = [network]
        let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
        let serialPath = url.appendingPathComponent("serial.log").path
        FileManager.default.createFile(atPath: serialPath, contents: nil)
        let serialOut = FileHandle(forWritingAtPath: serialPath)!
        serial.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: nil, fileHandleForWriting: serialOut)
        config.serialPorts = [serial]
        try config.validate()
        try config.validateSaveRestoreSupport()
        vm = VZVirtualMachine(configuration: config)
        retained.append(serialOut)
    }
    func reply(_ id: Any, _ value: [String: Any] = [:], error: Error? = nil) {
        var message = value; message["id"] = id
        if let error = error { message["error"] = String(describing: error) }
        outputLock.lock(); defer { outputLock.unlock() }
        let data = try! JSONSerialization.data(withJSONObject: message)
        FileHandle.standardOutput.write(data + Data([10]))
    }
    func forward(_ guestPort: UInt32) throws -> UInt16 {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        var addr = sockaddr_in(); addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size); addr.sin_family = sa_family_t(AF_INET); addr.sin_addr.s_addr = inet_addr("127.0.0.1"); addr.sin_port = 0
        let bound = withUnsafePointer(to: &addr) { p in p.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
        guard bound == 0, listen(fd, 16) == 0 else { close(fd); throw POSIXError(.EADDRINUSE) }
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        withUnsafeMutablePointer(to: &addr) { p in p.withMemoryRebound(to: sockaddr.self, capacity: 1) { _ = getsockname(fd, $0, &size) } }
        forwarding.append(fd)
        DispatchQueue.global().async {
            while true {
                let client = accept(fd, nil, nil); if client < 0 { break }
                DispatchQueue.main.async {
                    guard let device = self.vm.socketDevices.first as? VZVirtioSocketDevice else { close(client); return }
                    device.connect(toPort: guestPort) { result in
                        switch result {
                        case .failure: close(client)
                        case .success(let connection):
                            let remote = connection.fileDescriptor
                            _ = fcntl(remote, F_SETFL, fcntl(remote, F_GETFL) & ~O_NONBLOCK)
                            // The lifetime of both pumps retains the VZ connection.
                            let group = DispatchGroup()
                            for (from, to) in [(client, remote), (remote, client)] {
                                group.enter(); DispatchQueue.global().async {
                                    var bytes = [UInt8](repeating: 0, count: 65536)
                                    while true {
                                        let n = read(from, &bytes, bytes.count); if n <= 0 { break }
                                        var offset = 0
                                        while offset < n { let sent = bytes.withUnsafeBytes { write(to, $0.baseAddress!.advanced(by: offset), n-offset) }; if sent <= 0 { break }; offset += sent }
                                        if offset < n { break }
                                    }
                                    shutdown(to, SHUT_WR); group.leave()
                                }
                            }
                            group.notify(queue: .global()) { close(client); withExtendedLifetime(connection) {} }
                        }
                    }
                }
            }
        }
        return UInt16(bigEndian: addr.sin_port)
    }
    func command(_ request: [String: Any]) {
        let id = request["id"] ?? 0
        let done: (Result<Void, Error>) -> Void = { result in switch result { case .success: self.reply(id, ["state": self.vm.state.rawValue]); case .failure(let error): self.reply(id, error: error) } }
        let saved: (Error?) -> Void = { self.reply(id, ["state": self.vm.state.rawValue], error: $0) }
        do {
            switch request["op"] as? String {
            case "start": vm.start(completionHandler: done)
            case "pause": vm.pause(completionHandler: done)
            case "resume": vm.resume(completionHandler: done)
            case "shutdown": try vm.requestStop(); reply(id)
            case "stop": vm.stop(completionHandler: saved)
            case "save": vm.saveMachineStateTo(url: URL(fileURLWithPath: request["path"] as! String), completionHandler: saved)
            case "restore": vm.restoreMachineStateFrom(url: URL(fileURLWithPath: request["path"] as! String), completionHandler: saved)
            case "forward": reply(id, ["port": try forward(UInt32(request["port"] as! Int))])
            case "status": reply(id, ["state": vm.state.rawValue])
            default: reply(id, error: NSError(domain: "VM", code: 1, userInfo: [NSLocalizedDescriptionKey: "Unknown operation"]))
            }
        } catch { reply(id, error: error) }
    }
}

signal(SIGPIPE, SIG_IGN)
do {
    let runner = try Runner(root: CommandLine.arguments[1], isolated: CommandLine.arguments.contains("--isolated"))
    runner.reply(0, ["ready": true, "isolated": CommandLine.arguments.contains("--isolated")])
    DispatchQueue.global().async {
        while let line = readLine() {
            do { let request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! [String: Any]; DispatchQueue.main.async { runner.command(request) } }
            catch { runner.reply(-1, error: error) }
        }
        // EOF means the owning harness is gone. Never leave its VM running.
        DispatchQueue.main.async { if runner.vm.canStop { runner.vm.stop { _ in exit(0) } } else { exit(0) } }
    }
    dispatchMain()
} catch { fputs("VM configuration failed: \(error)\n", stderr); exit(1) }
