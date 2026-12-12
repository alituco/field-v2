package com.field.field

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Geocoder
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import io.flutter.embedding.android.FlutterFragmentActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.util.Locale
import kotlin.concurrent.thread

class MainActivity : FlutterFragmentActivity() {
    private val locationCode = 4170
    private val main = Handler(Looper.getMainLooper())
    private var pending: MethodChannel.Result? = null
    private var listener: LocationListener? = null
    private val locationTimeout = Runnable { finishLookup("failed") }
    private val manager by lazy { getSystemService(LocationManager::class.java) }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "fieldrush/signup_location")
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "detectRegion" -> {
                        finishLookup("failed")
                        pending = result
                        if (checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) ==
                            PackageManager.PERMISSION_GRANTED) {
                            findRegion()
                        } else {
                            requestPermissions(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION), locationCode)
                        }
                    }
                    "cancel" -> {
                        finishLookup("failed")
                        result.success(null)
                    }
                    "openSettings" -> {
                        try {
                            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                Uri.parse("package:$packageName")))
                            result.success(null)
                        } catch (_: Exception) {
                            result.error("unavailable", null, null)
                        }
                    }
                    else -> result.notImplemented()
                }
            }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int, permissions: Array<out String>, grantResults: IntArray
    ) {
        if (requestCode != locationCode) {
            super.onRequestPermissionsResult(requestCode, permissions, grantResults)
            return
        }
        if (pending == null) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            findRegion()
        } else {
            finishLookup("denied")
        }
    }

    // One foreground sample. No continuous or background location collection.
    @SuppressLint("MissingPermission")
    @Suppress("DEPRECATION")
    private fun findRegion() {
        val request = pending ?: return
        try {
            val service = manager ?: return finishLookup("failed")
            val provider = when {
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                    service.isProviderEnabled(LocationManager.FUSED_PROVIDER) -> LocationManager.FUSED_PROVIDER
                service.isProviderEnabled(LocationManager.NETWORK_PROVIDER) -> LocationManager.NETWORK_PROVIDER
                else -> return finishLookup("denied")
            }
            if (!Geocoder.isPresent()) return finishLookup("failed")
            val sample = object : LocationListener {
                override fun onLocationChanged(location: Location) {
                    if (request !== pending) return
                    // Platform reverse geocoding can block. Return only the
                    // play region, never the sample or the street address.
                    val app = applicationContext
                    thread(name = "signup-region") {
                        val region = try {
                            val place = Geocoder(app, Locale.US)
                                .getFromLocation(location.latitude, location.longitude, 1)
                                ?.firstOrNull()
                            when (place?.countryCode) {
                                "BH" -> "bahrain"
                                "US" -> when (place.adminArea) {
                                    "AZ", "Arizona" -> "phoenix"
                                    null -> "failed"
                                    else -> "outside"
                                }
                                null -> "failed"
                                else -> "outside"
                            }
                        } catch (_: Exception) {
                            "failed"
                        }
                        main.post { if (request === pending) finishLookup(region) }
                    }
                }

                override fun onProviderDisabled(provider: String) {
                    if (request === pending) finishLookup("denied")
                }

                override fun onProviderEnabled(provider: String) = Unit
                override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
            }
            listener = sample
            main.postDelayed(locationTimeout, 10_000)
            service.requestSingleUpdate(provider, sample, Looper.getMainLooper())
        } catch (_: SecurityException) {
            finishLookup("denied")
        } catch (_: Exception) {
            finishLookup("failed")
        }
    }

    private fun finishLookup(region: String) {
        main.removeCallbacks(locationTimeout)
        listener?.let { old -> runCatching { manager?.removeUpdates(old) } }
        listener = null
        val reply = pending
        pending = null
        reply?.success(region)
    }

    override fun onDestroy() {
        finishLookup("failed")
        super.onDestroy()
    }
}
