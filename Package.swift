// swift-tools-version: 5.9
import PackageDescription

// AnnadataCapacitorScreenRecorder — Swift Package for Capacitor 9 (SPM-only, no CocoaPods).
let package = Package(
    name: "AnnadataCapacitorScreenRecorder",
    platforms: [.iOS(.v16)],
    products: [
        .library(
            name: "AnnadataCapacitorScreenRecorder",
            targets: ["AnnadataCapacitorScreenRecorder"]
        )
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor.git", from: "9.0.0")
    ],
    targets: [
        .target(
            name: "AnnadataCapacitorScreenRecorder",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor")
            ],
            path: "ios/Sources/ScreenRecorderPlugin",
            linkerSettings: [
                .linkedFramework("ReplayKit"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("CoreMedia"),
                .linkedFramework("CoreVideo"),
                .linkedFramework("UIKit")
            ]
        )
    ]
)
